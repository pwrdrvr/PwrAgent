import { migrateHotCpuCaptureRules, type HotCpuCaptureRules } from "@pwragent/shared/hot-cpu-rules";
import { bundledGitDirectory, bundledGitExecutable, bundledGitLfsExecutable } from "../bundled-git";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { detectUsageSpendAlerts } from "../app-server/usage-spend-alerts";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import * as gitDiscovery from "../settings/git-discovery";
import { suggestedSlackAppName } from "../messaging/messaging-settings-domain";
import { readDesktopSettingsConfig, retireLegacyDesktopSettings } from "../settings/desktop-config";
import {
  MemoryDesktopSecretStore,
  type DesktopSecretStore,
} from "../settings/desktop-secret-store";
import { readBootstrapAppearance } from "../settings/appearance-bootstrap";
import {
  DESKTOP_APPEARANCE_FONTS_DEFAULT,
  DESKTOP_TEXT_SIZES,
} from "@pwragent/shared/contracts/settings";
import { issueProviderDiscoveryPermit } from "../settings/provider-discovery-permit";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { CodexDiscoveryCoordinator } from "../codex-discovery-coordinator";
import type { ManagedCodexRuntime } from "../codex-managed-runtime";
import { StateDb } from "../state/state-db";
import { DurableConfigSnapshotStore } from "../storage/durable-config-snapshot-store";
import { createTempStateDb } from "./sqlite-test-utils";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { TestTokenMiserStore as TokenMiserStore } from "./token-miser-test-store";

// `DesktopSettingsService` builds a real `CodexDiscoveryCoordinator` unless the
// test injects one, and the kit's probe runs `codex --version` against every
// install location on this machine. See the stub for what it reproduces.
vi.mock("@pwrdrvr/codex-discovery", async (importOriginal) => {
  const { stubbedCodexDiscovery } = await import(
    "./helpers/codex-discovery-stub"
  );
  return stubbedCodexDiscovery(
    await importOriginal<typeof import("@pwrdrvr/codex-discovery")>(),
  );
});

const tempRoots: string[] = [];
const messagingAcknowledgment = { acknowledgedAt: "2026-11-22T12:00:00.000Z", providers: [] };

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function createTempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-"));
  tempRoots.push(root);
  return root;
}

function existsOrEmpty(filePath: string): boolean {
  return !fs.existsSync(filePath) || fs.readFileSync(filePath, "utf8") === "";
}

/**
 * The bundle's directories first, then exactly what the child inherited.
 * Deriving the expectation from bundledGitEnvironment instead would agree
 * with a version of it that dropped the inherited PATH altogether.
 */
function expectBundledGitPath(actual: string | undefined, inherited: string[]): void {
  const entries = (actual ?? "").split(path.delimiter);
  expect(entries.slice(0, 2)).toEqual([
    path.dirname(bundledGitExecutable()),
    path.dirname(bundledGitLfsExecutable()),
  ]);
  // The bundle's own entries and the installed keychain helper's git-core
  // are the only additions PwrAgent makes.
  expect(entries.filter((entry) =>
    !entry.startsWith(bundledGitDirectory())
    && !entry.endsWith(path.join("libexec", "git-core")))).toEqual(inherited);
}

describe("DesktopSettingsService", () => {
  it("drains superseded discovery caches and closes admission before quit", async () => {
    const releases: Array<() => void> = [];
    const discovery = vi.spyOn(gitDiscovery, "discoverGitCommands").mockImplementation(
      () => new Promise((resolve) => {
        releases.push(() => resolve({ candidates: [] }));
      }),
    );
    try {
      const service = new DesktopSettingsService({
        configPath: path.join(createTempRoot(), "config.toml"),
        env: {},
        secretStore: new MemoryDesktopSecretStore(),
      });
      const first = service.refreshGitDiscovery();
      const second = service.refreshGitDiscovery();
      expect(discovery).toHaveBeenCalledTimes(2);
      let closed = false;
      const closing = service.closeCommandDiscovery().then(() => { closed = true; });
      releases[1]();
      await second;
      expect(closed).toBe(false);
      releases[0]();
      await first;
      await closing;
      await service.refreshGitDiscovery();
      expect(discovery).toHaveBeenCalledTimes(2);
    } finally {
      discovery.mockRestore();
    }
  });

  it("refuses default Codex launch arguments after an invalid cold-start profile", () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, '[models.codex]\nconfig_overrides=[42]');
    const service = new DesktopSettingsService({
      configPath, env: {}, secretStore: new MemoryDesktopSecretStore(),
    });
    expect(() => service.resolveCodexConfigOverrides()).toThrow("invalid profile configuration");
  });

  it("persists and projects Codex overlays independently of the authentication home", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const codexHome = path.join(root, "codex");
    const service = new DesktopSettingsService({
      configPath, env: { CODEX_HOME: codexHome },
      secretStore: new MemoryDesktopSecretStore(),
    });
    expect(service.resolveCodexConfigOverrides()).toEqual([]);
    const overrides = ['model_provider="local"', 'model_providers.local.base_url="http://127.0.0.1:1234/v1"'];
    await service.writeConfigPatchTargeted({ models: { codex: { configOverrides: overrides } } });
    expect(service.resolveCodexConfigOverrides()).toEqual(overrides);
    expect((await service.readSettingsProjection()).models.codex.configOverrides)
      .toEqual({ value: overrides, source: "config" });
    const detached = service.resolveCodexConfigOverrides();
    detached.push('model="mutated"');
    expect(service.resolveCodexConfigOverrides()).toEqual(overrides);
    expect(service.resolveCodexSpawnEnv().CODEX_HOME).toBe(codexHome);
    expect(fs.existsSync(path.join(codexHome, "config.toml"))).toBe(false);
    await service.writeConfigPatchTargeted({ models: { codex: { configOverrides: [] } } });
    expect(service.resolveCodexConfigOverrides()).toEqual([]);
  });

  it("persists explicit local model pricing declarations and can clear them", async () => {
    const service = new DesktopSettingsService({
      configPath: path.join(createTempRoot(), "config.toml"), env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    expect(service.resolveCodexLocalModelIds()).toEqual([]);
    const localModelIds = ["/models/bonsai.gguf"];
    await service.writeConfigPatchTargeted({ models: { codex: { localModelIds } } });
    expect(service.resolveCodexLocalModelIds()).toEqual(localModelIds);
    expect((await service.readSettingsProjection()).models.codex.localModelIds)
      .toEqual({ value: localModelIds, source: "config" });
    await service.writeConfigPatchTargeted({ models: { codex: { localModelIds: [] } } });
    expect(service.resolveCodexLocalModelIds()).toEqual([]);
  });

  it("does not scan Token Miser accounting for an ordinary settings projection", async () => {
    const service = new DesktopSettingsService({
      configPath: path.join(createTempRoot(), "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    const scan = vi.spyOn(TokenMiserStore.prototype, "listMetadata");
    try {
      await service.readSettingsProjection();
      await service.writeConfigPatchTargeted({ general: { developerMode: true } });
      await service.readSettingsProjection();
      expect(scan).not.toHaveBeenCalled();
    } finally {
      scan.mockRestore();
    }
  });

  it("keeps explicit Token Miser usage reads fresh independently of settings", async () => {
    const root = createTempRoot();
    const writer = new TokenMiserStore(path.join(root, "state", "token-miser", "objects"));
    const service = new DesktopSettingsService({
      tokenMiserStore: writer,
      configPath: path.join(root, "config.toml"), env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    expect((await service.readTokenMiserUsage()).interceptionCount).toBe(0);
    await writer.store({
      threadId: "fixture-thread", turnId: "fixture-turn", toolUseId: "fixture-tool",
      toolName: "fixture", output: "fixture output",
      replacementCharacters: 4, summary: { summary: "fixture", usefulDetails: [] },
    });
    const usage = await service.readTokenMiserUsage();
    expect(usage.interceptionCount).toBe(1);
    await service.readSettingsProjection();
    expect(await service.readTokenMiserUsage()).toEqual(usage);
    expect((await service.readSettingsProjection()).runtime.tokenMiser)
      .not.toHaveProperty("interceptionCount");
  });

  it("projects runtime rejection without changing auth-file discovery", async () => {
    const { codexAuthState } = await import("../codex-auth-state");
    const root = createTempRoot();
    const service = new DesktopSettingsService({
      configPath: path.join(root, "config.toml"),
      env: { CODEX_HOME: path.join(root, "codex") },
      secretStore: new MemoryDesktopSecretStore(),
    });
    const initial = service.readCodexProfiles();
    const profile = initial.profiles[0]!;
    codexAuthState.reject(profile.codexHome);
    try {
      expect(service.readCodexProfiles().profiles[0]).toMatchObject({
        authenticationRequired: true,
        hasAuthFile: profile.hasAuthFile,
      });
      expect((await service.readSettingsProjection()).models.codex.profiles.profiles[0])
        .toMatchObject({ authenticationRequired: true });
    } finally {
      codexAuthState.verified(profile.codexHome);
    }
    expect(service.readCodexProfiles().profiles[0]?.authenticationRequired).toBeUndefined();
  });

  it("restores stored Git overrides and updates cached child environments when cleared", async () => {
    const service = new DesktopSettingsService({
      configPath: path.join(createTempRoot(), "config.toml"),
      env: { PATH: path.dirname(process.execPath) },
      secretStore: new MemoryDesktopSecretStore(),
    });
    const initial = service.resolveCodexSpawnEnv();
    expect(initial.GIT_EXEC_PATH).toBeDefined();
    await service.writeConfigPatchTargeted({ applications: { git: { path: process.execPath } } });
    expect(service.resolveGitCommandPreference()).toBe(process.execPath);
    const custom = service.resolveCodexSpawnEnv();
    expect(custom).toBe(initial);
    expect(custom.GIT_EXEC_PATH).toBeUndefined();
    expect(custom.PATH?.split(path.delimiter)[0]).toBe(path.dirname(process.execPath));
    expect(service.resolveIntegratedTerminalCommands()).toContain(process.execPath);
    await service.writeConfigPatchTargeted({ applications: { git: { path: "" } } });
    expect(service.resolveGitCommandPreference()).toBeUndefined();
    expect(service.resolveCodexSpawnEnv().GIT_EXEC_PATH).toBeDefined();
  });

  it("reads secret storage availability without loading the full Settings projection or secrets", () => {
    const secretStore = new MemoryDesktopSecretStore();
    const service = new DesktopSettingsService({
      configPath: path.join(createTempRoot(), "config.toml"),
      env: {},
      secretStore,
    });
    const projection = vi.spyOn(service, "readSettingsProjection");
    const getSecret = vi.spyOn(secretStore, "getSecret");
    const hasSecret = vi.spyOn(secretStore, "hasSecret");
    const state = service.readSecretStorageState();
    expect(state).toEqual({ available: true, backend: "memory", encrypted: false });
    expect(state).not.toBe(secretStore.describe());
    expect(projection).not.toHaveBeenCalled();
    expect(getSecret).not.toHaveBeenCalled();
    expect(hasSecret).not.toHaveBeenCalled();
  });

  it("defaults port forwarding off and persists explicit owner permission", async () => {
    const service = new DesktopSettingsService({
      configPath: path.join(createTempRoot(), "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    expect((await service.readSettingsProjection()).federation.allowPortForwarding)
      .toEqual({ value: false, source: "default" });
    for (const allowed of [true, false]) {
      await service.writeConfigPatchTargeted({ federation: { allowPortForwarding: allowed } });
      expect((await service.readSettingsProjection()).federation.allowPortForwarding)
        .toEqual({ value: allowed, source: "config" });
      expect(service.readFederationConfig().allowPortForwarding).toBe(allowed);
    }
  });

  it.each(["future_v4", "EXPERIMENTAL_V3", "experimental_v3 "])("defaults unknown federation protocol %s to legacy and round-trips explicit modes", async unknown => {
    const configPath = path.join(createTempRoot(), "config.toml");
    const original = '[federation]\n# Keep this pairing\nmode = "dual"\nprotocol_mode = "' + unknown + '"\n';
    fs.writeFileSync(configPath, original);
    const service = new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    const read = async () => (await service.readSettingsProjection()).federation.protocolMode;
    expect(await read()).toEqual({ value: "legacy", source: "default" });
    expect(fs.readFileSync(configPath, "utf8")).toBe(original);
    for (const protocolMode of ["experimental_v3", "auto", "force_legacy"] as const) {
      await service.writeConfigPatchTargeted({ federation: { protocolMode } });
      expect(await read()).toEqual({ value: protocolMode, source: "config" });
      expect(service.readFederationConfig().protocolMode).toBe(protocolMode);
      expect(fs.readFileSync(configPath, "utf8")).toContain('protocol_mode = "' + protocolMode + '"');
    }
    await service.writeConfigPatchTargeted({ federation: { protocolMode: "legacy" } });
    expect(await read()).toEqual({ value: "legacy", source: "default" });
    const saved = fs.readFileSync(configPath, "utf8");
    expect(saved).not.toContain("protocol_mode");
    expect(saved).toContain('# Keep this pairing\nmode = "dual"');
  });

  it("projects direct connections, the PwrDrvr Connect route, and VPN preference with defaults", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    fs.writeFileSync(configPath, '[federation]\nmode = "client"\n');
    const service = new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    const read = async () => {
      const { directConnections, pwrdrvrConnectPhones, pwrdrvrConnectRoute, vpnPreference } = (await service.readSettingsProjection()).federation;
      return { directConnections, pwrdrvrConnectPhones, pwrdrvrConnectRoute, vpnPreference };
    };
    expect(await read()).toEqual({
      directConnections: { value: false, source: "default" },
      pwrdrvrConnectPhones: { value: false, source: "default" },
      pwrdrvrConnectRoute: { value: "fallback", source: "default" },
      vpnPreference: { value: "avoid", source: "default" },
    });
    await service.writeConfigPatchTargeted({
      federation: { directConnections: true, pwrdrvrConnectPhones: true, pwrdrvrConnectRoute: "first", vpnPreference: "prefer" },
    });
    expect(await read()).toEqual({
      directConnections: { value: true, source: "config" },
      pwrdrvrConnectPhones: { value: true, source: "config" },
      pwrdrvrConnectRoute: { value: "first", source: "config" },
      vpnPreference: { value: "prefer", source: "config" },
    });
    await service.writeConfigPatchTargeted({ federation: { vpnPreference: "avoid" } });
    expect((await read()).vpnPreference).toEqual({ value: "avoid", source: "config" });
    const invalidPath = path.join(createTempRoot(), "config.toml");
    fs.writeFileSync(invalidPath, '[federation]\nvpn_preference = "bogus"\n');
    const invalidService = new DesktopSettingsService({ configPath: invalidPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    expect((await invalidService.readSettingsProjection()).federation.vpnPreference)
      .toEqual({ value: "avoid", source: "default" });
  });

  it("projects this instance's member role, with full as an absent key", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    expect((await service.readSettingsProjection()).federation.memberRole)
      .toEqual({ value: "full", source: "default" });
    await service.writeConfigPatchTargeted({ federation: { memberRole: "contained" } });
    expect((await service.readSettingsProjection()).federation.memberRole)
      .toEqual({ value: "contained", source: "config" });
    await service.writeConfigPatchTargeted({ federation: { memberRole: "full" } });
    expect((await service.readSettingsProjection()).federation.memberRole)
      .toEqual({ value: "full", source: "default" });
    expect(fs.readFileSync(configPath, "utf8")).not.toMatch(/member_role/);
  });

  it("persists an explicit federation compression opt-out in the settings snapshot", async () => {
    const service = new DesktopSettingsService({
      configPath: path.join(createTempRoot(), "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    await service.writeConfigPatchTargeted({ federation: { compressionEnabled: false } });
    expect((await service.readSettingsProjection()).federation.compressionEnabled)
      .toEqual({ value: false, source: "config" });
    await service.writeConfigPatchTargeted({ federation: { compressionEnabled: true } });
    expect((await service.readSettingsProjection()).federation.compressionEnabled)
      .toEqual({ value: true, source: "config" });
  });
  it("resolves routine runtime settings from narrow store domains", () => {
    const root = createTempRoot();
    const configPath = path.join(root, "missing-config.toml");
    const domains = {
      applications: { gh: { path: "/store/bin/gh" } },
      experimental: {
        codexDefaultModeRequestUserInput: true,
        managedReview: true,
      },
      general: {
        appearance: {
          theme: "system",
          darkTheme: "tangerine-dark",
          lightTheme: "tangerine-light",
          density: "mission-control",
          sidebarTextSize: "md",
          transcriptTextSize: "md",
        },
        settings: {
          confirmQuitWithInProgressThreads: false,
          developerMode: true,
          notificationsEnabled: true,
          pdfAnalysisEnabled: false,
        },
      },
      git: { defaultPrAutoDispatchEnabled: false },
      integratedTerminal: { windowsShell: "pwsh" },
      messaging: {
        feishu: { tenantRegion: "lark" },
        mattermost: { serverUrl: "https://chat.example.com" },
      },
      models: {
        codex: { allowFast: false, path: "/store/bin/codex" },
        providerDefaults: { codex: { model: "gpt-test" } },
        providerThreadMigrations: { codex: { fromModel: "old", toModel: "new" } },
      },
      onboarding: { completed: false, completedSource: "" },
      updates: { channel: "prerelease", train: "beta" },
      worktrees: { storage: "in-repo" },
    };
    const read = vi.fn((domain: keyof typeof domains) => domains[domain]);
    const service = new DesktopSettingsService({
      configPath,
      configStore: { read } as never,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect(service.resolveCodexCommandPreference()).toBe("/store/bin/codex");
    expect(service.resolveCodexFastAllowed()).toBe(false);
    expect(service.resolveConfirmQuitWithInProgressThreads()).toBe(false);
    expect(service.resolveDeveloperMode()).toBe(true);
    expect(service.resolveGhCommandPreference()).toBe("/store/bin/gh");
    expect(service.resolveIntegratedTerminalWindowsShell()).toBe("pwsh");
    expect(service.resolveManagedReviewEnabled()).toBe(true);
    expect(service.resolveMattermostServerUrlSync()).toBe(
      "https://chat.example.com",
    );
    expect(service.resolveNotificationsEnabled()).toBe(true);
    expect(service.resolveOnboardingCompleted()).toBe(false);
    expect(service.resolvePdfAnalysisEnabled()).toBe(false);
    expect(service.resolveUpdateChannel()).toBe("prerelease");
    expect(service.resolveUpdateTrain()).toBe("beta");
    expect(service.resolveWorktreeStorage()).toBe("in-repo");
    expect(fs.existsSync(configPath)).toBe(false);
  });

  it("serves repeated Token Miser and runtime reads from memory across a config toggle", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    const configStore = new DesktopConfigStore({ configPath });
    const discover = vi.fn(async () => ({
      candidates: [{ command: "/ordinary/codex", source: "path" as const,
        executable: true, selected: true, version: "0.153.4" }],
      selectedCommand: "/ordinary/codex",
    }));
    const service = new DesktopSettingsService({
      configPath, configStore, env: {}, secretStore: new MemoryDesktopSecretStore(),
      codexDiscoveryCoordinator: { discover, invalidate: vi.fn(), resolve: vi.fn() },
    });
    await service.refreshCodexDiscovery(issueProviderDiscoveryPermit("settings-user-action"));
    const reload = vi.spyOn(configStore, "reloadFromDisk");
    const project = vi.spyOn(service, "readSettingsProjection");
    const readFile = vi.spyOn(fs, "readFileSync");
    try {
      for (const enabled of [false, true]) {
        // Model an observed config change; its write/reload is outside the hot loop.
        await configStore.write({ experimental: { tokenMiserEnabled: enabled } }, ["experimental"]);
        reload.mockClear();
        readFile.mockClear();
        discover.mockClear();
        for (let i = 0; i < 3; i += 1) {
          expect(service.resolveTokenMiserEnabled()).toBe(enabled);
          expect(service.resolveTokenMiserDefaultEnabled()).toBe(true);
          expect((await service.resolveCodexCommand()).command).toBe("/ordinary/codex");
        }
        expect(reload).not.toHaveBeenCalled();
        expect(readFile).not.toHaveBeenCalled();
        expect(discover).not.toHaveBeenCalled();
        expect(project).not.toHaveBeenCalled();
      }
    } finally {
      readFile.mockRestore();
      reload.mockRestore();
      project.mockRestore();
      configStore.dispose();
    }
  });

  it("runs discovery only for a permitted refresh", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const discover = vi.fn(async () => ({
      candidates: [
        {
          command: "/opt/codex",
          executable: true,
          selected: true,
          source: "config" as const,
          version: "0.126.0",
        },
      ],
      selectedCommand: "/opt/codex",
      selectedSource: "config" as const,
    }));
    const invalidate = vi.fn();
    const service = new DesktopSettingsService({
      codexDiscoveryCoordinator: {
        discover,
        invalidate,
        resolve: vi.fn(async () => ({
          command: "/opt/codex",
          source: "config" as const,
          version: "0.126.0",
        })),
      },
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    await service.readSettingsProjection();
    expect(discover).not.toHaveBeenCalled();
    await service.refreshCodexDiscovery(
      issueProviderDiscoveryPermit("settings-user-action"),
    );
    expect(discover).toHaveBeenCalledWith(undefined, {
      allowStaleSuccess: false,
      force: true,
      signal: expect.any(AbortSignal),
    });

    await service.writeConfigPatchTargeted({
      models: { codex: { path: "/opt/codex" } },
    });
    expect(invalidate).toHaveBeenCalledOnce();
    expect(discover).toHaveBeenCalledOnce();
  });

  it("flags a Codex older than the newest models need, and clears it after a restart on a newer one", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, "", "utf8");
    // A real Homebrew-shaped layout, so the advisory can name the installer.
    const cellarBin = path.join(root, "opt", "Cellar", "codex", "0.152.0", "bin");
    fs.mkdirSync(cellarBin, { recursive: true });
    const cellarCodex = path.join(cellarBin, "codex");
    fs.writeFileSync(cellarCodex, "");
    const shim = path.join(root, "bin-codex");
    fs.symlinkSync(cellarCodex, shim);
    const serviceAt = (version: string) => new DesktopSettingsService({
      configPath, env: {},
      secretStore: new MemoryDesktopSecretStore(),
      codexDiscoveryCoordinator: new CodexDiscoveryCoordinator({
        resolveEnv: async () => ({}),
        discover: async () => ({
          candidates: [{
            command: shim, source: "path", executable: true, selected: true, version,
          }],
          selectedCommand: shim,
          selectedSource: "path",
        }),
      }),
    });
    const permit = () => issueProviderDiscoveryPermit("settings-user-action");

    const old = serviceAt("0.152.0");
    await old.refreshCodexDiscovery(permit());
    expect((await old.readSettingsProjection()).models.codex.versionAdvisory)
      .toEqual({
        version: "0.152.0",
        minimumVersion: "0.159.0",
        command: shim,
        installer: "homebrew",
        upgradeCommand: "brew upgrade codex",
      });

    // The running process keeps the executable it started with, so an in-place
    // upgrade is not credited until PwrAgent restarts.
    const restarted = serviceAt("0.159.0");
    await restarted.refreshCodexDiscovery(permit());
    expect((await restarted.readSettingsProjection()).models.codex.versionAdvisory)
      .toBeUndefined();
  });

  it("credits an in-place upgrade once a new app server generation runs it", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, "", "utf8");
    const cellarBin = path.join(root, "opt", "Cellar", "codex", "0.152.0", "bin");
    fs.mkdirSync(cellarBin, { recursive: true });
    fs.writeFileSync(path.join(cellarBin, "codex"), "");
    const shim = path.join(root, "bin-codex");
    fs.symlinkSync(path.join(cellarBin, "codex"), shim);
    const service = new DesktopSettingsService({
      configPath, env: {},
      secretStore: new MemoryDesktopSecretStore(),
      codexDiscoveryCoordinator: new CodexDiscoveryCoordinator({
        resolveEnv: async () => ({}),
        discover: async () => ({
          candidates: [{ command: shim, source: "path", executable: true, selected: true, version: "0.152.0" }],
          selectedCommand: shim,
          selectedSource: "path",
        }),
      }),
    });
    await service.refreshCodexDiscovery(issueProviderDiscoveryPermit("settings-user-action"));
    // The running session keeps this selection.
    await expect(service.resolveCodexCommand()).resolves.toMatchObject({ command: shim, version: "0.152.0" });
    expect((await service.readSettingsProjection()).models.codex.versionAdvisory)
      .toEqual(expect.objectContaining({ version: "0.152.0" }));

    // Another command's report is not this selection's.
    service.noteRunningCodexVersion("/elsewhere/codex", "0.170.0");
    await expect(service.resolveCodexCommand()).resolves.toMatchObject({ version: "0.152.0" });

    service.noteRunningCodexVersion(shim, "0.170.0");
    await expect(service.resolveCodexCommand()).resolves.toEqual({ command: shim, source: "path", version: "0.170.0" });
    const discovery = (await service.readSettingsProjection()).models.codex;
    expect(discovery.versionAdvisory).toBeUndefined();
    expect(discovery.discovery.candidates[0]).toEqual(expect.objectContaining({ command: shim, version: "0.170.0" }));
  });

  it("launches the executable a path change selects, even when Codex starts during the write", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, "", "utf8");
    const { dbPath, tempDir } = createTempStateDb("pwragent-settings-db-");
    tempRoots.push(tempDir);
    const db = StateDb.open(dbPath);
    const configStore = new DesktopConfigStore({ configPath, storage: new DurableConfigSnapshotStore(db) });
    const automatic = path.join(root, "auto-codex");
    const standalone = path.join(root, "standalone-codex");
    const coordinator = new CodexDiscoveryCoordinator({
      resolveEnv: async () => ({}),
      discover: async (params) => {
        const command = params?.configuredCommand || automatic;
        const source = params?.configuredCommand ? "config" : "path";
        return {
          candidates: [{ command, source, executable: true, selected: true, version: "0.150.0" }],
          selectedCommand: command,
          selectedSource: source,
        };
      },
    });
    const service = new DesktopSettingsService({
      configPath, configStore, env: {},
      secretStore: new MemoryDesktopSecretStore(),
      codexDiscoveryCoordinator: coordinator,
    });
    const permit = issueProviderDiscoveryPermit("settings-user-action");
    try {
      await service.refreshCodexDiscovery(permit);
      // A running session retains this selection.
      await expect(service.resolveCodexCommand()).resolves.toMatchObject({ command: automatic });
      // The write's providers publication starts a new app server at once, as
      // the registry's subscription does; it resolves its command right then.
      let launched: Promise<{ command: string }> | undefined;
      const stop = configStore.subscribe(["providers"], () => {
        launched ??= service.resolveCodexCommand();
      });
      await service.writeConfigPatchTargeted({ models: { codex: { path: standalone } } }, permit);
      stop();
      expect(launched).toBeDefined();
      await expect(launched).resolves.toMatchObject({ command: standalone });
    } finally {
      configStore.dispose();
      db.close();
    }
  });

  it("refreshes the saved Codex path, version, rejection, and auto selection before returning", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, "", "utf8");
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const { dbPath, tempDir } = createTempStateDb("pwragent-settings-db-");
    tempRoots.push(tempDir);
    const db = StateDb.open(dbPath);
    const configStore = new DesktopConfigStore({ configPath, storage: new DurableConfigSnapshotStore(db) });
    const automatic = path.join(root, "auto-codex");
    const standalone = path.join(root, "standalone-codex");
    const invalid = path.join(root, "missing-codex");
    const coordinator = new CodexDiscoveryCoordinator({
      resolveEnv: async () => ({}),
      discover: async (params) => {
        const command = params?.configuredCommand || automatic;
        const valid = command !== invalid;
        const source = params?.configuredCommand ? "config" : "path";
        return {
          candidates: [{
            command,
            source,
            executable: valid,
            selected: valid,
            ...(valid ? { version: "0.150.0" } : { failureReason: "not_executable" }),
          }],
          ...(valid ? { selectedCommand: command, selectedSource: source } : {}),
        };
      },
    });
    const service = new DesktopSettingsService({
      configPath, configStore, env: {},
      secretStore: new MemoryDesktopSecretStore(),
      codexDiscoveryCoordinator: coordinator,
    });
    const permit = issueProviderDiscoveryPermit("settings-user-action");
    try {
      await service.refreshCodexDiscovery(permit);
      // Pin the old selection as a running session would.
      await expect(service.resolveCodexCommand()).resolves.toMatchObject({ command: automatic });
      const { writes } = await measureSqliteWrites(async () => {
        await service.writeConfigPatchTargeted({ models: { codex: { path: standalone } } }, permit);
      });
      const snapshot = await service.readSettingsProjection();
      expect(snapshot.models.codex.discovery).toMatchObject({
        selectedCommand: standalone,
        candidates: [expect.objectContaining({
          command: standalone, source: "config", selected: true, version: "0.150.0",
        })],
      });
      await expect(service.resolveCodexCommand()).resolves.toMatchObject({ command: standalone });
      expectSqliteWriteBudget({
        scenario: "settings-save-codex-path",
        note: "one config publication and one discovery publication per explicit Codex path save; no idle writes",
        writes,
      });

      await service.writeConfigPatchTargeted({ models: { codex: { path: invalid } } }, permit);
      expect((await service.readSettingsProjection()).models.codex.discovery).toMatchObject({
        candidates: [expect.objectContaining({
          command: invalid, selected: false, failureReason: "not_executable",
        })],
      });
      await expect(service.resolveCodexCommand()).rejects.toThrow("has not selected an executable");

      await service.writeConfigPatchTargeted({ models: { codex: { path: "" } } }, permit);
      expect((await service.readSettingsProjection()).models.codex.discovery.selectedCommand).toBe(automatic);
      await expect(service.resolveCodexCommand()).resolves.toMatchObject({ command: automatic });
    } finally {
      configStore.dispose();
      db.close();
      vi.unstubAllEnvs();
    }
  });

  it("loads TOML values from the desktop config path", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[experimental]",
        'chat_reply_composer = "tiptap-chips"',
        "",
        "[general]",
        "confirm_quit_with_in_progress_threads = false",
        "developer_mode = true",
        "notifications_enabled = true",
        "",
        "[messaging]",
        "allow_full_access_thread_resume = false",
        "allow_full_access_escalation = false",
        'full_access_warning = "always"',
        "input_debounce_ms = 750",
        'tool_update_mode = "show_more"',
        "show_streaming_option = true",
        "",
        "[image_uploads]",
        "pasted_image_max_patches = 4096",
        "",
        "[updates]",
        'channel = "prerelease"',
        'train = "stable"',
        'selection_source = "user"',
        "",
        "[federation]",
        'mode = "gateway"',
        'listen_host = "127.0.0.1"',
        "listen_port = 47830",
        'public_url = "https://pwragent.example.com"',
        'gateway_url = "https://pwragent.example.com"',
        "cloudflare_mtls_enabled = true",
        "cloudflare_access_service_auth_enabled = true",
        "",
        "[messaging.attachments]",
        'image_profile = "high"',
        "",
        "[messaging.telegram]",
        "enabled = true",
        "streaming_responses = true",
        'authorized_user_ids = ["111111111", "222222222"]',
        "authorized_supergroups = []",
        "",
        "[messaging.discord]",
        "streaming_responses = true",
        'application_id = "123456789012345678"',
        'authorized_guilds = ["guild-one"]',
        "",
        "[models.codex]",
        'path = "codex-beta"',
        'profile = "work"',
        "",
        "[applications.editor]",
        'preferred_id = "vscode"',
        "",
        "[applications.terminal]",
        'preferred_id = "ghostty"',
        "",
        "[applications.gh]",
        'path = "/opt/homebrew/bin/gh"',
      ].join("\n"),
      "utf8",
    );

    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 10,
    });

    const snapshot = await service.readSettingsProjection();

    expect(snapshot.fetchedAt).toBe(10);
    expect(snapshot.experimental.chatReplyComposer).toEqual({
      value: "tiptap-wysiwyg-markdown-chips",
      source: "default",
    });
    expect(snapshot.general.developerMode).toEqual({
      value: true,
      source: "config",
    });
    expect(snapshot.general.confirmQuitWithInProgressThreads).toEqual({
      value: false,
      source: "config",
    });
    expect(snapshot.general.notificationsEnabled).toEqual({
      value: true,
      source: "config",
    });
    expect(snapshot.messaging.toolUpdateMode).toEqual({
      value: "show_more",
      source: "config",
    });
    expect(snapshot.messaging.managerToolUpdateMode).toEqual({
      value: "show_none",
      source: "default",
    });
    expect(snapshot.messaging.showStreamingOption).toEqual({
      value: true,
      source: "config",
    });
    expect(snapshot.messaging.inputDebounceMs).toEqual({
      value: 750,
      source: "config",
    });
    expect(snapshot.messaging.allowFullAccessThreadResume).toEqual({
      value: false,
      source: "config",
    });
    expect(snapshot.messaging.allowFullAccessEscalation).toEqual({
      value: false,
      source: "config",
    });
    expect(snapshot.messaging.fullAccessWarning).toEqual({
      value: "always",
      source: "config",
    });
    expect(snapshot.imageUploads.pastedImageMaxPatches).toEqual({
      value: 4096,
      source: "config",
    });
    expect(snapshot.updates.channel).toEqual({
      value: "prerelease",
      source: "config",
    });
    expect(snapshot.updates.train).toEqual({
      value: "stable",
      source: "config",
    });
    expect(snapshot.updates.selectionSource).toBe("user");
    expect(snapshot.federation).toMatchObject({
      mode: { value: "gateway", source: "config" },
      listenHost: { value: "127.0.0.1", source: "config" },
      listenPort: { value: 47830, source: "config" },
      compressionEnabled: { value: true, source: "default" },
      publicUrl: {
        value: "https://pwragent.example.com",
        source: "config",
      },
      gatewayUrl: {
        value: "https://pwragent.example.com",
        source: "config",
      },
      cloudflareMtlsEnabled: { value: true, source: "config" },
      cloudflareAccessServiceAuthEnabled: { value: true, source: "config" },
      cloudflareAccessOAuthEnabled: { value: false, source: "default" },
      instancePrivateKey: { configured: false, source: "unset", writable: true },
      noiseStaticPrivateKey: {
        configured: false,
        source: "unset",
        writable: true,
      },
      cloudflareClientCertificate: {
        configured: false,
        source: "unset",
        writable: true,
      },
      cloudflareClientPrivateKey: {
        configured: false,
        source: "unset",
        writable: true,
      },
      cloudflareAccessClientId: {
        configured: false,
        source: "unset",
        writable: true,
      },
      cloudflareAccessClientSecret: {
        configured: false,
        source: "unset",
        writable: true,
      },
    });
    expect(snapshot.messaging.attachments.imageProfile).toEqual({
      value: "high",
      source: "config",
    });
    expect(snapshot.messaging.telegram.enabled).toEqual({
      value: true,
      source: "config",
    });
    expect(snapshot.messaging.telegram.streamingResponses).toEqual({
      value: true,
      source: "config",
    });
    expect(snapshot.messaging.telegram.authorizedUserIds.value).toEqual([
      { id: "111111111", displayName: "" },
      { id: "222222222", displayName: "" },
    ]);
    expect(snapshot.messaging.telegram.authorizedSupergroups.value).toEqual([]);
    expect(snapshot.messaging.discord.applicationId.value).toBe(
      "123456789012345678",
    );
    expect(snapshot.messaging.discord.streamingResponses).toEqual({
      value: true,
      source: "config",
    });
    expect(snapshot.messaging.discord.authorizedGuilds.value).toEqual([
      { id: "guild-one", displayName: "" },
    ]);
    expect(snapshot.models.codex.path).toEqual({
      value: "codex-beta",
      source: "config",
    });
    expect(snapshot.models.codex.profile).toEqual({
      value: "work",
      source: "config",
    });
    expect(snapshot.models.codex.profiles.effectiveCodexHome).toMatch(
      /\.codex\/profiles\/work$/,
    );
    expect(snapshot.applications.preferredEditorId).toEqual({
      value: "vscode",
      source: "config",
    });
    expect(snapshot.applications.preferredTerminalId).toEqual({
      value: "ghostty",
      source: "config",
    });
    expect(snapshot.applications.gh.path).toEqual({
      value: "/opt/homebrew/bin/gh",
      source: "config",
    });
    expect(snapshot.worktrees.storage).toEqual({
      value: "user-home",
      source: "default",
    });
    expect(snapshot.worktrees.effectivePath).toMatch(
      /\.pwragent\/worktrees$/,
    );
  });

  it("defaults the update channel from the running app version", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const initial = await service.readSettingsProjection();
    expect(initial.updates.channel).toEqual({
      value: "latest",
      source: "default",
    });
    expect(initial.updates.train).toEqual({
      value: "stable",
      source: "default",
    });
    expect(service.resolveUpdateChannel()).toBe("latest");
    expect(service.resolveUpdateTrain()).toBe("stable");

    await service.writeConfigPatchTargeted({
      updates: {
        channel: "prerelease",
        train: "beta",
      },
    });

    const afterPrerelease = fs.readFileSync(configPath, "utf8");
    expect(afterPrerelease).toContain("[updates]");
    expect(afterPrerelease).toContain('channel = "prerelease"');
    expect(afterPrerelease).toContain('train = "beta"');
    expect((await service.readSettingsProjection()).updates.channel).toEqual({
      value: "prerelease",
      source: "config",
    });
    expect((await service.readSettingsProjection()).updates.train).toEqual({
      value: "beta",
      source: "config",
    });
    expect(service.resolveUpdateChannel()).toBe("prerelease");
    expect(service.resolveUpdateTrain()).toBe("beta");

    await service.writeConfigPatchTargeted({
      updates: {
        channel: "latest",
        train: "stable",
      },
    });

    const afterDefault = fs.readFileSync(configPath, "utf8");
    expect(afterDefault).toContain('channel = "latest"');
    expect(afterDefault).toContain('train = "stable"');
    expect((await service.readSettingsProjection()).updates.channel).toEqual({
      value: "latest",
      source: "config",
    });
    expect((await service.readSettingsProjection()).updates.train).toEqual({
      value: "stable",
      source: "config",
    });
  });

  it("round-trips the Discord response-mode hierarchy", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    await service.writeConfigPatchTargeted({
      messaging: {
        discord: {
          responseMode: "mention_only",
          authorizedGuilds: [
            {
              id: "1480556454498009351",
              displayName: "Test server",
              responseMode: "every_message",
            },
          ],
          responseModeOverrides: [
            {
              id: "1480556454498009352",
              displayName: "release-chat",
              responseMode: "mention_only",
            },
          ],
        },
      },
    });

    const snapshot = await service.readSettingsProjection();
    expect(snapshot.messaging.discord.responseMode).toEqual({
      value: "mention_only",
      source: "config",
    });
    expect(snapshot.messaging.discord.authorizedGuilds.value).toEqual([
      {
        id: "1480556454498009351",
        displayName: "Test server",
        responseMode: "every_message",
      },
    ]);
    expect(snapshot.messaging.discord.responseModeOverrides.value).toEqual([
      {
        id: "1480556454498009352",
        displayName: "release-chat",
        responseMode: "mention_only",
      },
    ]);

    const contents = fs.readFileSync(configPath, "utf8");
    expect(contents).toContain('response_mode = "mention_only"');
    expect(contents).toContain("[[messaging.discord.authorized_guilds]]");
    expect(contents).toContain("[[messaging.discord.response_mode_overrides]]");
  });

  it("infers Beta Prerelease from an alpha desktop version", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      appVersion: "1.1.0-alpha.7",
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const snapshot = await service.readSettingsProjection();
    expect(snapshot.updates.selectionSource).toBe("inferred");
    expect(snapshot.updates.train).toEqual({
      value: "beta",
      source: "default",
    });
    expect(snapshot.updates.channel).toEqual({
      value: "prerelease",
      source: "default",
    });
    expect(service.resolveUpdateTrain()).toBe("beta");
    expect(service.resolveUpdateChannel()).toBe("prerelease");
  });

  it("re-infers a legacy half-pair config from the running build", async () => {
    // `channel` shipped before `train` did, so every config written by an
    // older build carries `channel` alone. Reading that half pair as a
    // deliberate Stable pin is what offered a 1.1.0-alpha install the last
    // stable release forever and never told it about the newer alpha its own
    // binary came from. A half pair is indistinguishable from "never chose".
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      ["[updates]", 'channel = "prerelease"', ""].join("\n"),
    );
    const service = new DesktopSettingsService({
      appVersion: "1.1.0-beta.2",
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const snapshot = await service.readSettingsProjection();
    expect(snapshot.updates.selectionSource).toBe("inferred");
    expect(snapshot.updates.train).toEqual({
      value: "beta",
      source: "default",
    });
    expect(snapshot.updates.channel).toEqual({
      value: "latest",
      source: "default",
    });
    expect(service.resolveUpdateTrain()).toBe("beta");
    expect(service.resolveUpdateChannel()).toBe("latest");
  });

  it("honors a legacy complete non-default pair as an existing pin", async () => {
    // A complete pair that is not the historical unchosen pair could only
    // have been written by a deliberate click, so it survives the migration
    // without a `selection_source` key to prove it.
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      ["[updates]", 'channel = "latest"', 'train = "beta"', ""].join("\n"),
    );
    const service = new DesktopSettingsService({
      appVersion: "1.0.3",
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const snapshot = await service.readSettingsProjection();
    expect(snapshot.updates.selectionSource).toBe("user");
    expect(snapshot.updates.train).toEqual({ value: "beta", source: "config" });
    expect(snapshot.updates.channel).toEqual({
      value: "latest",
      source: "config",
    });
  });

  it("re-infers a legacy config holding only the shipped default pair", async () => {
    // Stable/Latest is what every pre-`selection_source` config landed on
    // when nobody had chosen, so it carries no evidence of a choice.
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      ["[updates]", 'channel = "latest"', 'train = "stable"', ""].join("\n"),
    );
    const service = new DesktopSettingsService({
      appVersion: "1.1.0-alpha.7",
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const snapshot = await service.readSettingsProjection();
    expect(snapshot.updates.selectionSource).toBe("inferred");
    expect(snapshot.updates.train.value).toBe("beta");
    expect(snapshot.updates.channel.value).toBe("prerelease");
  });

  it("pins the pair once the operator picks a slot, and follows the binary until then", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const options = {
      appVersion: "1.1.0-alpha.7",
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    };
    const service = new DesktopSettingsService(options);

    expect((await service.readSettingsProjection()).updates.selectionSource)
      .toBe("inferred");

    await service.writeConfigPatchTargeted({
      updates: { channel: "latest", train: "stable" },
    });

    // `selection_source` is derived by the write path, not sent by the
    // caller — naming either axis is what makes the pair a pin.
    expect(fs.readFileSync(configPath, "utf8")).toContain(
      'selection_source = "user"',
    );
    const pinned = await service.readSettingsProjection();
    expect(pinned.updates.selectionSource).toBe("user");
    expect(pinned.updates.train).toEqual({ value: "stable", source: "config" });
    expect(pinned.updates.channel).toEqual({
      value: "latest",
      source: "config",
    });

    // The pin survives a reopen on the same alpha binary — the whole point
    // of persisting it is that inference no longer runs.
    const reopened = new DesktopSettingsService(options);
    expect(reopened.resolveUpdateTrain()).toBe("stable");
    expect(reopened.resolveUpdateChannel()).toBe("latest");
  });

  it("keeps a pin whose other axis did not survive the round trip", async () => {
    // Re-inferring the whole pair on a half-written pin would discard the
    // axis that IS valid and silently un-pin the selection.
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[updates]",
        'train = "stable"',
        'selection_source = "user"',
        "",
      ].join("\n"),
    );
    const service = new DesktopSettingsService({
      appVersion: "1.1.0-alpha.7",
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const snapshot = await service.readSettingsProjection();
    expect(snapshot.updates.selectionSource).toBe("user");
    expect(snapshot.updates.train).toEqual({
      value: "stable",
      source: "config",
    });
    expect(snapshot.updates.channel).toEqual({
      value: "latest",
      source: "default",
    });
  });

  it("keeps an explicit Stable choice on a Beta binary", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      appVersion: "1.1.0-beta.2",
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect(service.resolveUpdateTrain()).toBe("beta");
    await service.writeConfigPatchTargeted({
      updates: {
        train: "stable",
        channel: "latest",
      },
    });
    expect(service.resolveUpdateTrain()).toBe("stable");
    expect(service.resolveUpdateChannel()).toBe("latest");
    expect(fs.readFileSync(configPath, "utf8")).toContain('train = "stable"');
  });

  it("persists and reuses a federation Noise static keypair", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const secretStore = new MemoryDesktopSecretStore();
    const service = new DesktopSettingsService({ configPath, env: {}, secretStore });
    const beforeCreation = await service.readSettingsProjection();
    expect(beforeCreation.federation.noiseStaticPrivateKey.configured).toBe(false);

    const first = await service.getOrCreateFederationNoiseStaticKeyPair();
    expect(first.privateKeyBase64.length).toBeGreaterThan(0);
    expect(Buffer.from(first.publicKeyBase64, "base64").length).toBe(32);
    const afterCreation = await service.readSettingsProjection();
    expect(afterCreation.federation.noiseStaticPrivateKey.configured).toBe(true);

    // A fresh service over the same secret store reuses the persisted key.
    const reopened = new DesktopSettingsService({ configPath, env: {}, secretStore });
    const second = await reopened.getOrCreateFederationNoiseStaticKeyPair();
    expect(second.privateKeyBase64).toBe(first.privateKeyBase64);
    expect(second.publicKeyBase64).toBe(first.publicKeyBase64);

    // Stored under its own secret name, distinct from the Ed25519 identity.
    expect(await secretStore.getSecret("federationNoiseStaticPrivateKey")).toBe(
      first.privateKeyBase64,
    );
    expect(
      await secretStore.getSecret("federationInstancePrivateKey"),
    ).toBeUndefined();
  });

  it("defaults federation settings and exposes stored federation secrets", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const secretStore = new MemoryDesktopSecretStore();
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore,
    });

    const initial = await service.readSettingsProjection();
    expect(initial.federation).toMatchObject({
      mode: { value: "disabled", source: "default" },
      listenHost: { value: "127.0.0.1", source: "default" },
      listenPort: { value: 47830, source: "default" },
      compressionEnabled: { value: true, source: "default" },
      publicUrl: { value: "", source: "default" },
      gatewayUrl: { value: "", source: "default" },
      cloudflareMtlsEnabled: { value: false, source: "default" },
      cloudflareAccessServiceAuthEnabled: {
        value: false,
        source: "default",
      },
      cloudflareAccessOAuthEnabled: {
        value: false,
        source: "default",
      },
      instancePrivateKey: { configured: false, source: "unset", writable: true },
      noiseStaticPrivateKey: {
        configured: false,
        source: "unset",
        writable: true,
      },
    });

    await service.writeConfigPatchTargeted({
      federation: {
        mode: "client",
        gatewayUrl: "https://pwragent.example.com",
      },
    });
    await service.replaceSecret("federationInstancePrivateKey", "private-key");

    const snapshot = await service.readSettingsProjection();
    expect(snapshot.federation).toMatchObject({
      mode: { value: "client", source: "config" },
      gatewayUrl: {
        value: "https://pwragent.example.com",
        source: "config",
      },
      instancePrivateKey: {
        configured: true,
        source: "keychain",
        writable: true,
      },
    });
  });

  it("defaults developer mode from the app packaging mode and persists overrides", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      defaultDeveloperMode: false,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const initial = await service.readSettingsProjection();
    expect(initial.general.developerMode).toEqual({
      value: false,
      source: "default",
    });
    expect(service.resolveDeveloperMode()).toBe(false);

    await service.writeConfigPatchTargeted({
      general: {
        developerMode: true,
      },
    });

    const saved = fs.readFileSync(configPath, "utf8");
    expect(saved).toContain("[general]");
    expect(saved).toContain("developer_mode = true");
    expect((await service.readSettingsProjection()).general.developerMode).toEqual({
      value: true,
      source: "config",
    });
    expect(service.resolveDeveloperMode()).toBe(true);
  });

  it("defaults PDF analysis on and persists its opt-out", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect((await service.readSettingsProjection()).general.pdfAnalysisEnabled).toEqual({
      value: true,
      source: "default",
    });
    expect(service.resolvePdfAnalysisEnabled()).toBe(true);

    await service.writeConfigPatchTargeted({
      general: { pdfAnalysisEnabled: false },
    });

    expect(fs.readFileSync(configPath, "utf8")).toContain(
      "pdf_analysis_enabled = false",
    );
    expect((await service.readSettingsProjection()).general.pdfAnalysisEnabled).toEqual({
      value: false,
      source: "config",
    });
    expect(service.resolvePdfAnalysisEnabled()).toBe(false);

    await service.writeConfigPatchTargeted({
      general: { pdfAnalysisEnabled: true },
    });

    expect(fs.readFileSync(configPath, "utf8")).not.toContain("pdf_analysis_enabled");
    expect((await service.readSettingsProjection()).general.pdfAnalysisEnabled).toEqual({
      value: true,
      source: "default",
    });
  });

  it("lazily migrates CPU rules, keeps a downgrade mirror and round-trips the pruned config", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    const legacy = [
      "[general]",
      "# Representative operator comment",
      'hot_cpu_profiling_trigger_mode = "slowburn"',
      "hot_cpu_profiling_slowburn_threshold_percent = 26",
      "",
    ].join("\n");
    fs.writeFileSync(configPath, legacy);
    const service = new DesktopSettingsService({
      appVersion: "1.5.9",
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    const initial = (await service.readSettingsProjection()).general.hotCpuProfilingCaptureRules;
    expect(initial).toMatchObject({
      source: "config", value: migrateHotCpuCaptureRules("slowburn", 26),
      effective: { rules: [{ id: "slowburn", thresholdPercent: 26, durationMs: 4_000, sampleCount: 2 }] },
    });
    expect(fs.readFileSync(configPath, "utf8")).toBe(legacy);

    const rules: HotCpuCaptureRules = {
      ...initial.value,
      highEnabled: true,
      highMode: "spike",
      spike: { thresholdPercent: 400, durationMs: 1_000 },
      sustained: { thresholdPercent: 180, durationMs: 20_000 },
      slowburn: { enabled: true, thresholdPercent: 105, durationMs: 60_000 },
    };
    await service.writeConfigPatchTargeted({ general: { hotCpuProfilingCaptureRules: rules } });
    await service.writeConfigPatchTargeted({ general: { hotCpuProfilingCaptureRules: rules } });
    const saved = fs.readFileSync(configPath, "utf8");
    expect(saved.match(/pwragent-legacy-settings key=hot_cpu_profiling_trigger_mode/g) ?? []).toHaveLength(1);
    expect(saved).toContain('kept_for_older_clients\nhot_cpu_profiling_trigger_mode = "spike"');
    expect(saved).toContain("# Representative operator comment");
    expect(readDesktopSettingsConfig(configPath).general?.hotCpuProfilingCaptureRules).toEqual(rules);

    // A downgraded client can change the mirror; the present rules remain authoritative.
    fs.writeFileSync(configPath, saved.replace('trigger_mode = "spike"', 'trigger_mode = "sustained"'));
    const withEnv = new DesktopSettingsService({
      configPath,
      env: {
        PWRAGENT_HOT_CPU_PROFILING_TRIGGER_MODE: "slowburn",
        PWRAGENT_HOT_CPU_PROFILING_SLOWBURN_THRESHOLD_PERCENT: "23.5",
        PWRAGENT_HOT_CPU_PROFILING_INTERVAL_MS: "500",
      },
      secretStore: new MemoryDesktopSecretStore(),
    });
    expect((await withEnv.readSettingsProjection()).general.hotCpuProfilingCaptureRules).toMatchObject({
      source: "env", overriddenByEnv: true, value: rules,
      effective: { intervalMs: 500, rules: [{ id: "slowburn", thresholdPercent: 23.5, durationMs: 1_000, sampleCount: 2 }] },
    });
  });

  it("keeps an overridden legacy sample count when saving only a CPU threshold", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    fs.writeFileSync(configPath, '[general]\nhot_cpu_profiling_trigger_mode = "sustained"\n');
    const service = new DesktopSettingsService({
      configPath, env: { PWRAGENT_HOT_CPU_PROFILING_INTERVAL_MS: "250" },
      secretStore: new MemoryDesktopSecretStore(),
    });
    const before = (await service.readSettingsProjection()).general.hotCpuProfilingCaptureRules;
    expect(before.effective.rules[0]).toMatchObject({ sampleCount: 2, durationMs: 500 });
    await service.writeConfigPatchTargeted({ general: { hotCpuProfilingCaptureRules: {
      ...before.value, sustained: { ...before.value.sustained, thresholdPercent: 63 },
    } } });
    const after = (await service.readSettingsProjection()).general.hotCpuProfilingCaptureRules;
    expect(after.effective.rules[0]).toEqual({ id: "sustained", thresholdPercent: 63, sampleCount: 2, durationMs: 500 });
    const { legacyIntervalTiming: _legacy, ...sustained } = after.value.sustained;
    await service.writeConfigPatchTargeted({ general: { hotCpuProfilingCaptureRules: {
      ...after.value, sustained: { ...sustained, durationMs: 6_000 },
    } } });
    expect((await service.readSettingsProjection()).general.hotCpuProfilingCaptureRules.effective.rules[0])
      .toMatchObject({ thresholdPercent: 63, sampleCount: 24, durationMs: 6_000 });
  });

  it.each(["", 'hot_cpu_profiling_trigger_mode = "invalid"\n'])(
    "saves canonical CPU rules without writing an unrecognized downgrade mirror (%j)",
    async (legacy) => {
      const configPath = path.join(createTempRoot(), "config.toml");
      if (legacy) fs.writeFileSync(configPath, "[general]\n" + legacy);
      const service = new DesktopSettingsService({
        appVersion: "1.5.9",
        configPath,
        env: {},
        secretStore: new MemoryDesktopSecretStore(),
      });
      const rules = migrateHotCpuCaptureRules();
      await service.writeConfigPatchTargeted({ general: { hotCpuProfilingCaptureRules: rules } });
      const saved = fs.readFileSync(configPath, "utf8");
      expect(saved).not.toContain("pwragent-legacy-settings");
      expect(saved.match(/hot_cpu_profiling_trigger_mode.*\n/g) ?? []).toEqual(legacy ? [legacy] : []);
      expect(readDesktopSettingsConfig(configPath).general?.hotCpuProfilingCaptureRules).toEqual(rules);
    },
  );

  it("rejects all-off rules and safely repairs invalid stored values at read time", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    const service = new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    const invalid = { ...migrateHotCpuCaptureRules(), highEnabled: false };
    await expect(service.writeConfigPatchTargeted({ general: { hotCpuProfilingCaptureRules: invalid } }))
      .rejects.toThrow("Enable at least one rule");
    expect(fs.existsSync(configPath)).toBe(false);
    fs.writeFileSync(configPath, [
      "[general]",
      'hot_cpu_profiling_trigger_mode = "slowburn"',
      "hot_cpu_profiling_high_enabled = false",
      "hot_cpu_profiling_slowburn_enabled = false",
      "hot_cpu_profiling_spike_duration_ms = 3000",
      "hot_cpu_profiling_sustained_threshold_percent = 401",
    ].join("\n"));
    const fromDisk = new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    expect((await fromDisk.readSettingsProjection()).general.hotCpuProfilingCaptureRules.value)
      .toEqual(migrateHotCpuCaptureRules("slowburn"));
  });

  it("converts the legacy trigger when its downgrade mirror retires despite a malformed rule key", () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    fs.writeFileSync(configPath, [
      "[general]",
      "# Representative operator comment",
      "# pwragent-legacy-settings key=hot_cpu_profiling_trigger_mode shape=mode-string used_through=1.4.16 kept_for_older_clients",
      'hot_cpu_profiling_trigger_mode = "slowburn"',
      "hot_cpu_profiling_slowburn_threshold_percent = 27",
      'hot_cpu_profiling_high_mode = "typo"',
    ].join("\n"));
    expect(retireLegacyDesktopSettings(configPath, "1.5.9").changed).toBe(false);
    expect(retireLegacyDesktopSettings(configPath, "1.6.0-alpha.1").retired)
      .toContain("general.hot_cpu_profiling_trigger_mode");
    const saved = fs.readFileSync(configPath, "utf8");
    expect(saved).not.toContain("hot_cpu_profiling_trigger_mode");
    expect(saved).toContain("# Representative operator comment");
    const migrated = migrateHotCpuCaptureRules("slowburn", 27);
    expect(readDesktopSettingsConfig(configPath).general?.hotCpuProfilingCaptureRules)
      .toEqual({ ...migrated, slowburn: { ...migrated.slowburn, legacyIntervalTiming: true } });
  });

  it("defaults hot CPU profiling to disabled and persists overrides", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const initial = await service.readSettingsProjection();
    expect(initial.general.hotCpuProfilingEnabled).toEqual({
      value: false,
      source: "default",
    });
    expect(initial.general.hotCpuProfilingStartDelayMs).toEqual({
      value: 0,
      source: "default",
    });
    expect(initial.general.hotCpuProfilingTriggerMode).toEqual({
      value: "sustained",
      source: "default",
    });
    expect(initial.general.hotCpuProfilingSlowburnThresholdPercent).toEqual({
      value: 15,
      source: "default",
    });
    expect(initial.general.hotCpuProfilingCaptureHeapSnapshot).toEqual({
      value: false,
      source: "default",
    });
    expect(initial.general.hotCpuProfilingCaptureChromiumTrace).toEqual({
      value: false,
      source: "default",
    });
    expect(initial.general.hotCpuProfilingHeapSnapshotLimit).toEqual({
      value: 2,
      source: "default",
    });
    expect(service.resolveHotCpuProfilingEnabled()).toBe(false);
    expect(service.resolveHotCpuProfilingStartDelayMs()).toBe(0);
    expect(service.resolveHotCpuProfilingTriggerMode()).toBe("sustained");
    expect(service.resolveHotCpuProfilingSlowburnThresholdPercent()).toBe(15);
    expect(service.resolveHotCpuProfilingCaptureHeapSnapshot()).toBe(false);
    expect(service.resolveHotCpuProfilingHeapSnapshotLimit()).toBe(2);

    await service.writeConfigPatchTargeted({
      general: {
        hotCpuProfilingEnabled: true,
        hotCpuProfilingStartDelayMs: 5000,
        hotCpuProfilingTriggerMode: "slowburn",
        hotCpuProfilingSlowburnThresholdPercent: 20,
        hotCpuProfilingCaptureChromiumTrace: true,
        hotCpuProfilingCaptureHeapSnapshot: true,
        hotCpuProfilingHeapSnapshotLimit: 3,
      },
    });

    const saved = fs.readFileSync(configPath, "utf8");
    expect(saved).toContain("[general]");
    expect(saved).toContain("hot_cpu_profiling_enabled = true");
    expect(saved).toContain("hot_cpu_profiling_start_delay_ms = 5000");
    expect(saved).toContain('hot_cpu_profiling_trigger_mode = "slowburn"');
    expect(saved).toContain("hot_cpu_profiling_slowburn_threshold_percent = 20");
    expect(saved).toContain("hot_cpu_profiling_capture_heap_snapshot = true");
    expect(saved).toContain("hot_cpu_profiling_capture_chromium_trace = true");
    expect(saved).toContain("hot_cpu_profiling_heap_snapshot_limit = 3");
    expect((await service.readSettingsProjection()).general.hotCpuProfilingEnabled).toEqual({
      value: true,
      source: "config",
    });
    expect(
      (await service.readSettingsProjection()).general.hotCpuProfilingStartDelayMs,
    ).toEqual({
      value: 5000,
      source: "config",
    });
    expect(
      (await service.readSettingsProjection()).general.hotCpuProfilingTriggerMode,
    ).toEqual({
      value: "slowburn",
      source: "config",
    });
    expect(
      (await service.readSettingsProjection()).general.hotCpuProfilingSlowburnThresholdPercent,
    ).toEqual({
      value: 20,
      source: "config",
    });
    expect(
      (await service.readSettingsProjection()).general.hotCpuProfilingCaptureHeapSnapshot,
    ).toEqual({
      value: true,
      source: "config",
    });
    expect((await service.readSettingsProjection()).general.hotCpuProfilingCaptureChromiumTrace).toEqual({
      value: true,
      source: "config",
    });
    expect(
      (await service.readSettingsProjection()).general.hotCpuProfilingHeapSnapshotLimit,
    ).toEqual({
      value: 3,
      source: "config",
    });
    expect(service.resolveHotCpuProfilingEnabled()).toBe(true);
    expect(service.resolveHotCpuProfilingStartDelayMs()).toBe(5000);
    expect(service.resolveHotCpuProfilingTriggerMode()).toBe("slowburn");
    expect(service.resolveHotCpuProfilingSlowburnThresholdPercent()).toBe(20);
    expect(service.resolveHotCpuProfilingCaptureHeapSnapshot()).toBe(true);
    expect(service.resolveHotCpuProfilingHeapSnapshotLimit()).toBe(3);
  });

  it("defaults notifications to disabled and persists overrides", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const initial = await service.readSettingsProjection();
    expect(initial.general.notificationsEnabled).toEqual({
      value: false,
      source: "default",
    });

    await service.writeConfigPatchTargeted({
      general: {
        notificationsEnabled: true,
      },
    });

    const saved = fs.readFileSync(configPath, "utf8");
    expect(saved).toContain("[general]");
    expect(saved).toContain("notifications_enabled = true");
    expect((await service.readSettingsProjection()).general.notificationsEnabled).toEqual({
      value: true,
      source: "config",
    });
  });

  it("defaults tool-output alert triggers off and persists independent opt-ins", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect((await service.readSettingsProjection()).general.toolOutputAlerts).toEqual({
      outputCapHitsEnabled: { value: false, source: "default" },
      repeatedLargeOutputsEnabled: { value: false, source: "default" },
      repeatedLargeOutputMinimumCalls: { value: 5, source: "default" },
      repeatedLargeOutputMinimumPercent: { value: 50, source: "default" },
      repeatedQueuedChecksEnabled: { value: false, source: "default" },
      monitorJobSuggestionsEnabled: { value: true, source: "default" },
    });

    await service.writeConfigPatchTargeted({
      general: {
        toolOutputAlerts: {
          monitorJobSuggestionsEnabled: false,
          repeatedLargeOutputsEnabled: true,
          repeatedLargeOutputMinimumCalls: 7,
          repeatedLargeOutputMinimumPercent: 65,
        },
      },
    });

    expect(fs.readFileSync(configPath, "utf8")).toContain(
      "repeated_large_outputs_enabled = true",
    );
    expect(fs.readFileSync(configPath, "utf8")).toContain(
      "repeated_large_output_minimum_calls = 7",
    );
    expect(fs.readFileSync(configPath, "utf8")).toContain(
      "repeated_large_output_minimum_percent = 65",
    );
    expect(service.resolveToolOutputAlertPolicy()).toEqual({
      outputCapHitsEnabled: false,
      repeatedLargeOutputsEnabled: true,
      repeatedLargeOutputMinimumCalls: 7,
      repeatedLargeOutputMinimumPercent: 65,
      repeatedQueuedChecksEnabled: false,
      monitorJobSuggestionsEnabled: false,
    });
    expect(fs.readFileSync(configPath, "utf8")).toContain("monitor_job_suggestions_enabled = false");
    expect((await service.readSettingsProjection()).general.toolOutputAlerts.monitorJobSuggestionsEnabled).toEqual({ value: false, source: "config" });
  });

  // Token Miser fails open, so an inert gate looks exactly like a thread with
  // nothing worth gating. The activation record is what lets Settings say the
  // feature is switched on but not actually running.
  it("surfaces a recorded Token Miser activation failure", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const stateDir = path.join(root, "state", "token-miser");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, "activation.json"),
      JSON.stringify({
        observedAt: 1_800_000_000_000,
        reason: "marketplace 'pwragent-local' is already added from a different source",
        state: "unavailable",
      }),
      "utf8",
    );
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const snapshot = await service.readSettingsProjection();
    expect(snapshot.runtime.tokenMiser?.activation).toMatchObject({
      state: "unavailable",
    });
    expect(snapshot.runtime.tokenMiser?.activation?.reason)
      .toContain("already added from a different source");
  });

  it("reports no activation claim when the profile never tried", async () => {
    const root = createTempRoot();
    const service = new DesktopSettingsService({
      configPath: path.join(root, "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect((await service.readSettingsProjection()).runtime.tokenMiser?.activation)
      .toBeUndefined();
  });

  it("defaults focused summaries off and persists their toggle without changing ordinary Token Miser", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    fs.writeFileSync(configPath, "# keep this comment\n[experimental]\ntoken_miser_enabled = true\n");
    const service = new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    expect(service.resolveTokenMiserFocusedSummariesEnabled()).toBe(false);
    expect((await service.readSettingsProjection()).experimental.tokenMiserFocusedSummariesEnabled).toEqual({ value: false, source: "default" });
    for (const enabled of [true, false]) {
      await service.writeConfigPatchTargeted({ experimental: { tokenMiserFocusedSummariesEnabled: enabled } });
      expect(service.resolveTokenMiserFocusedSummariesEnabled()).toBe(enabled);
      expect(service.resolveTokenMiserEnabled()).toBe(true);
      expect((await service.readSettingsProjection()).experimental.tokenMiserFocusedSummariesEnabled).toEqual({ value: enabled, source: "config" });
      expect(fs.readFileSync(configPath, "utf8")).toContain("# keep this comment");
      const reopened = new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
      expect(reopened.resolveTokenMiserFocusedSummariesEnabled()).toBe(enabled);
    }
  });

  it("defaults polling reviews off and persists their toggle", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    expect(service.resolveTokenMiserPollingReviewsEnabled()).toBe(false);
    expect((await service.readSettingsProjection()).experimental.tokenMiserPollingReviewsEnabled)
      .toEqual({ value: false, source: "default" });
    await service.writeConfigPatchTargeted({
      experimental: { tokenMiserPollingReviewsEnabled: true },
    });
    expect(service.resolveTokenMiserPollingReviewsEnabled()).toBe(true);
    const reopened = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    expect(reopened.resolveTokenMiserPollingReviewsEnabled()).toBe(true);
  });

  it("defaults diagnostic capture off and persists their toggle", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    expect(service.resolveTokenMiserDiagnosticsEnabled()).toBe(false);
    const projection = await service.readSettingsProjection();
    expect(projection.experimental.tokenMiserDiagnosticsEnabled)
      .toEqual({ value: false, source: "default" });
    // The same folder the registry's collector writes, shown even while off.
    expect(projection.runtime.tokenMiserDiagnosticsDirectory).toBe(
      path.join(path.dirname(configPath), "state", "token-miser", "diagnostics"),
    );
    await service.writeConfigPatchTargeted({
      experimental: { tokenMiserDiagnosticsEnabled: true },
    });
    expect(service.resolveTokenMiserDiagnosticsEnabled()).toBe(true);
    const reopened = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    expect(reopened.resolveTokenMiserDiagnosticsEnabled()).toBe(true);
  });

  it("defaults Token Miser unavailable with inherited thread use on", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect((await service.readSettingsProjection()).experimental.tokenMiserEnabled).toEqual({
      value: false,
      source: "default",
    });
    expect(service.resolveTokenMiserEnabled()).toBe(false);
    expect(
      (await service.readSettingsProjection()).experimental.tokenMiserDefaultEnabled,
    ).toEqual({
      value: true,
      source: "default",
    });
    expect(service.resolveTokenMiserDefaultEnabled()).toBe(true);

    await service.writeConfigPatchTargeted({
      experimental: {
        tokenMiserEnabled: true,
        tokenMiserDefaultEnabled: false,
      },
    });

    expect(fs.readFileSync(configPath, "utf8")).toContain([
      "[experimental]",
      "token_miser_enabled = true",
      "token_miser_default_enabled = false",
    ].join("\n"));
    expect(service.resolveTokenMiserEnabled()).toBe(true);
    expect(service.resolveTokenMiserDefaultEnabled()).toBe(false);
  });

  it("acquires and durably selects managed Codex when Token Miser becomes available", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const discover = vi.fn(async (configuredCommand?: string) => ({
      candidates: configuredCommand
        ? [{
            command: configuredCommand,
            executable: true,
            selected: true,
            source: "config" as const,
            version: "0.200.0-pwragent.1",
          }]
        : [],
      ...(configuredCommand
        ? {
            selectedCommand: configuredCommand,
            selectedSource: "config" as const,
          }
        : {}),
    }));
    const resolve = vi.fn(async () => ({
      command: "/usr/local/bin/codex",
      source: "path" as const,
      version: "0.999.0",
    }));
    const invalidate = vi.fn();
    const ensureManaged = vi.fn(async () => ({
      appServerCommand: "/managed/codex-app-server",
      codeModeHostCommand: "/managed/codex-code-mode-host",
      command: "/managed/codex",
      metadata: {
        asset: "pwragent-codex-0.200.0-pwragent.1-linux-x86_64.tar.gz",
        checkedAt: 1,
        installedAt: 1,
        repository: "pwrdrvr/codex",
        schemaVersion: 1,
        sha256: "a".repeat(64),
        tag: "pwragent-v0.200.0-pwragent.1",
        version: "0.200.0-pwragent.1",
      },
    }));
    const service = new DesktopSettingsService({
      codexDiscoveryCoordinator: { discover, invalidate, resolve },
      configPath,
      ensureManagedCodexRuntime: ensureManaged,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    await service.readSettingsProjection();
    expect(ensureManaged).not.toHaveBeenCalled();

    await service.writeConfigPatchTargeted(
      { experimental: { tokenMiserEnabled: true } },
      issueProviderDiscoveryPermit("settings-user-action"),
    );

    expect(ensureManaged).toHaveBeenNthCalledWith(1, {
      channel: "latest",
      checkMode: "force",
    });
    expect(invalidate).toHaveBeenCalledOnce();
    expect(discover).not.toHaveBeenCalled();
    await expect(service.resolveCodexCommand()).resolves.toEqual({
      command: "/managed/codex",
      source: "config",
      version: "0.200.0-pwragent.1",
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(fs.readFileSync(configPath, "utf8")).toContain(
      "token_miser_enabled = true",
    );
  });

  describe("PwrAgent Codex build setting", () => {
    function managedRuntime() {
      return {
        appServerCommand: "/managed/codex-app-server",
        codeModeHostCommand: "/managed/codex-code-mode-host",
        command: "/managed/codex",
        metadata: {
          asset: "pwragent-codex-0.200.0-pwragent.1-linux-x86_64.tar.gz",
          checkedAt: 1,
          installedAt: 1,
          repository: "pwrdrvr/codex",
          schemaVersion: 1,
          sha256: "a".repeat(64),
          tag: "pwragent-v0.200.0-pwragent.1",
          version: "0.200.0-pwragent.1",
        },
      };
    }

    function buildService(configPath: string, ensureManaged = vi.fn(async () => managedRuntime())) {
      const service = new DesktopSettingsService({
        codexDiscoveryCoordinator: {
          discover: vi.fn(async () => ({ candidates: [] })),
          invalidate: vi.fn(),
          resolve: vi.fn(async () => ({
            command: "/path/codex",
            source: "path" as const,
            version: "0.999.0",
          })),
        },
        configPath,
        ensureManagedCodexRuntime: ensureManaged,
        env: {},
        secretStore: new MemoryDesktopSecretStore(),
      });
      return { ensureManaged, service };
    }

    it("keeps the stock command for a profile opting in only to bounded shell output", async () => {
      const configPath = path.join(createTempRoot(), "config.toml");
      fs.writeFileSync(configPath, "[experimental]\ntoken_miser_bounded_commands = true\n");
      const ensureManaged = vi.fn(async () => managedRuntime());
      const service = new DesktopSettingsService({
        configPath, env: {}, secretStore: new MemoryDesktopSecretStore(), ensureManagedCodexRuntime: ensureManaged,
        codexDiscoveryCoordinator: {
          invalidate: vi.fn(), resolve: vi.fn(),
          discover: async () => ({
            candidates: [{ command: "/path/codex", source: "path", executable: true, selected: true, version: "0.169.0" }],
            selectedCommand: "/path/codex",
          }),
        },
      });
      expect(service.resolveTokenMiserBoundedCommands()).toBe(true);
      await service.writeConfigPatchTargeted({ models: { helperModels: { defaultModel: "global-codex",
        helpers: { token_miser_capture_codex: { backend: "claude" } },
      } } });
      expect(service.resolveHelperModelSettings().helpers.token_miser_capture_codex).toEqual({ backend: "claude" });
      expect(service.resolveTokenMiserBoundedHelper()).toBe("deterministic");
      // A stale viewer's excerpt-selector patch cannot broaden inference or introduce a retired key.
      await service.writeConfigPatchTargeted({ experimental: { tokenMiserBoundedHelper: "openai" } });
      expect(service.resolveTokenMiserGate()).toBe("none");
      expect(service.resolveTokenMiserSummarizer()).toBe("off");
      expect(fs.readFileSync(configPath, "utf8")).not.toContain("token_miser_bounded_helper");
      await service.writeConfigPatchTargeted({ experimental: { tokenMiserBoundedCommands: false } });
      expect(service.resolveTokenMiserBoundedCommands()).toBe(false);
      await service.writeConfigPatchTargeted({ experimental: { tokenMiserBoundedCommands: true } });
      expect(service.resolveTokenMiserEnabled()).toBe(false);
      expect(service.resolveManagedCodexEnabled()).toBe(false);
      await service.refreshCodexDiscovery(issueProviderDiscoveryPermit("settings-user-action"));
      await expect(service.resolveCodexCommand()).resolves.toMatchObject({ command: "/path/codex" });
      expect(ensureManaged).not.toHaveBeenCalled();
    });

    it("only authorizes the new inference frequency from an explicit split setting", async () => {
      const configPath = path.join(createTempRoot(), "config.toml");
      for (const legacy of ["deterministic", "configured", "openai", "jev", "local", "codex", "decision"]) {
        const raw = `[experimental]\n# keep me\ntoken_miser_bounded_helper = "${legacy}"\ntoken_miser_gate = 42\n`;
        fs.writeFileSync(configPath, raw);
        const { service } = buildService(configPath);
        expect(service.resolveTokenMiserGate()).toBe("none");
        expect(service.resolveTokenMiserSummarizer()).toBe("off");
        expect(fs.readFileSync(configPath, "utf8")).toBe(raw);
        await service.writeConfigPatchTargeted({ experimental: { tokenMiserSummarizer: "configured" } });
        expect(service.resolveTokenMiserBoundedHelper()).toBe("configured");
        await service.writeConfigPatchTargeted({ experimental: { tokenMiserGate: "jev" } });
        const saved = fs.readFileSync(configPath, "utf8");
        expect(saved).toContain('# keep me');
        expect(saved.match(/pwragent-legacy-settings key=token_miser_bounded_helper/g)).toHaveLength(1);
        expect(saved).toMatch(/kept_for_older_clients\ntoken_miser_bounded_helper = "jev"/u);
        const reloaded = buildService(configPath).service;
        expect(reloaded.resolveTokenMiserGate()).toBe("jev");
        expect(reloaded.resolveTokenMiserSummarizer()).toBe("configured");
      }
      fs.writeFileSync(configPath, "");
      const { service } = buildService(configPath);
      await service.writeConfigPatchTargeted({ experimental: { tokenMiserGate: "local" } });
      expect(fs.readFileSync(configPath, "utf8")).not.toContain("token_miser_bounded_helper");
      expect((await service.readSettingsProjection()).experimental.tokenMiserGate?.value).toBe("local");
    });

    it("downloads and selects the build without Token Miser", async () => {
      const configPath = path.join(createTempRoot(), "config.toml");
      const { ensureManaged, service } = buildService(configPath);

      await service.writeConfigPatchTargeted(
        { models: { codex: { managedBuilds: true } } },
        issueProviderDiscoveryPermit("settings-user-action"),
      );

      expect(ensureManaged).toHaveBeenNthCalledWith(1, {
        channel: "latest",
        checkMode: "force",
      });
      await expect(service.resolveCodexCommand()).resolves.toMatchObject({
        command: "/managed/codex",
      });
      const codex = (await service.readSettingsProjection()).models.codex;
      expect(codex.managedBuilds?.value).toBe(true);
      // Token Miser is off, so nothing but the operator's choice holds it.
      expect(codex.managedBuildsRequiredBy).toBeUndefined();
      expect(service.resolveTokenMiserEnabled()).toBe(false);
      expect(fs.readFileSync(configPath, "utf8")).toContain("managed_builds = true");
    });

    it("checks for the build on a later launch only while it is wanted", async () => {
      const root = createTempRoot();
      const configPath = path.join(root, "config.toml");
      const first = buildService(configPath);
      await first.service.refreshCodexDiscovery(
        issueProviderDiscoveryPermit("settings-user-action"),
      );
      // Not wanted, so discovery never reaches for a download.
      expect(first.ensureManaged).not.toHaveBeenCalled();

      fs.writeFileSync(configPath, "[models.codex]\nmanaged_builds = true\n");
      const second = buildService(configPath);
      await second.service.refreshCodexDiscovery(
        issueProviderDiscoveryPermit("settings-user-action"),
      );
      expect(second.ensureManaged).toHaveBeenCalledOnce();
      await expect(second.service.resolveCodexCommand()).resolves.toMatchObject({
        command: "/managed/codex",
      });
      await second.service.refreshCodexDiscovery(
        issueProviderDiscoveryPermit("settings-user-action"),
      );
      expect(second.ensureManaged).toHaveBeenNthCalledWith(2, expect.objectContaining({
        checkMode: "force",
      }));
    });

    it("leaves the setting off when the first install fails", async () => {
      const configPath = path.join(createTempRoot(), "config.toml");
      const { service } = buildService(
        configPath,
        vi.fn(async () => {
          throw new Error("offline");
        }),
      );

      await expect(service.writeConfigPatchTargeted(
        { models: { codex: { managedBuilds: true } } },
        issueProviderDiscoveryPermit("settings-user-action"),
      )).rejects.toThrow("offline");

      expect(
        (await service.readSettingsProjection()).models.codex.managedBuilds?.value,
      ).toBe(false);
    });

    it("is required while Token Miser is on, and hands Codex back when both are off", async () => {
      const configPath = path.join(createTempRoot(), "config.toml");
      const { ensureManaged, service } = buildService(configPath);
      const permit = issueProviderDiscoveryPermit("settings-user-action");

      await service.writeConfigPatchTargeted(
        { experimental: { tokenMiserEnabled: true } },
        permit,
      );
      expect(
        (await service.readSettingsProjection()).models.codex.managedBuildsRequiredBy,
      ).toBe("token-miser");
      ensureManaged.mockClear();

      // The saved choice can still be written; it just cannot take the build
      // away from a feature that needs it.
      await service.writeConfigPatchTargeted(
        { models: { codex: { managedBuilds: false } } },
        issueProviderDiscoveryPermit("settings-user-action"),
      );
      expect(service.resolveManagedCodexEnabled()).toBe(true);
      expect(ensureManaged).not.toHaveBeenCalled();
      await expect(service.resolveCodexCommand()).resolves.toMatchObject({
        command: "/managed/codex",
      });

      await service.writeConfigPatchTargeted(
        { experimental: { tokenMiserEnabled: false } },
        issueProviderDiscoveryPermit("settings-user-action"),
      );
      expect(service.resolveManagedCodexEnabled()).toBe(false);
      expect(
        (await service.readSettingsProjection()).models.codex.managedBuildsRequiredBy,
      ).toBeUndefined();
    });

    it("keeps the build when Token Miser goes off but the operator asked for it", async () => {
      const configPath = path.join(createTempRoot(), "config.toml");
      const { service } = buildService(configPath);
      const permit = () => issueProviderDiscoveryPermit("settings-user-action");

      await service.writeConfigPatchTargeted(
        { models: { codex: { managedBuilds: true } } },
        permit(),
      );
      await service.writeConfigPatchTargeted(
        { experimental: { tokenMiserEnabled: true } },
        permit(),
      );
      await service.writeConfigPatchTargeted(
        { experimental: { tokenMiserEnabled: false } },
        permit(),
      );

      expect(service.resolveManagedCodexEnabled()).toBe(true);
      await expect(service.resolveCodexCommand()).resolves.toMatchObject({
        command: "/managed/codex",
      });
    });
  });

  it("leaves Token Miser off when the first managed Codex install fails", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const invalidate = vi.fn();
    const service = new DesktopSettingsService({
      codexDiscoveryCoordinator: {
        discover: vi.fn(async () => ({ candidates: [] })),
        invalidate,
        resolve: vi.fn(async () => {
          throw new Error("not installed");
        }),
      },
      configPath,
      ensureManagedCodexRuntime: vi.fn(async () => {
        throw new Error("No compatible signed Codex release is available.");
      }),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    await expect(service.writeConfigPatchTargeted(
      { experimental: { tokenMiserEnabled: true } },
      issueProviderDiscoveryPermit("settings-user-action"),
    )).rejects.toThrow("No compatible signed Codex release");

    expect(service.resolveTokenMiserEnabled()).toBe(false);
    expect(invalidate).not.toHaveBeenCalled();
    expect(existsOrEmpty(configPath)).toBe(true);
  });

  it("keeps Settings readable without falling back when managed Codex is unavailable", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    fs.writeFileSync(configPath, [
      "[experimental]",
      "token_miser_enabled = true",
      "",
    ].join("\n"));
    const discover = vi.fn(async () => ({ candidates: [] }));
    const resolve = vi.fn(async () => ({
      command: "/path/codex",
      source: "path" as const,
    }));
    const service = new DesktopSettingsService({
      codexDiscoveryCoordinator: {
        discover,
        invalidate: vi.fn(),
        resolve,
      },
      configPath,
      ensureManagedCodexRuntime: vi.fn(async () => {
        throw new Error("Verified managed Codex is temporarily unavailable.");
      }),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    await expect(service.readSettingsProjection()).resolves.not.toMatchObject({
      runtime: {
        tokenMiser: {
          managedCodex: {
            state: "unavailable",
            reason: "Verified managed Codex is temporarily unavailable.",
          },
        },
      },
    });
    expect(discover).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    await service.refreshStartupDiscovery(
      issueProviderDiscoveryPermit("startup"),
    );
    await expect(service.readSettingsProjection()).resolves.toMatchObject({
      runtime: {
        tokenMiser: {
          managedCodex: {
            state: "unavailable",
            reason: "Verified managed Codex is temporarily unavailable.",
          },
        },
      },
    });
    await expect(service.resolveCodexCommand()).rejects.toThrow(
      "Check again under Setup in Settings → Codex",
    );
    expect(resolve).not.toHaveBeenCalled();
  });

  it("uses last-known-good while discovery is pending and saves its replacement for the next process", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const previous = path.join(root, "previous-codex");
    const replacement = path.join(root, "replacement-codex");
    fs.writeFileSync(previous, "fixture", { mode: 0o755 });
    fs.writeFileSync(replacement, "fixture", { mode: 0o755 });
    const configStore = new DesktopConfigStore({ configPath });
    configStore.recordProviderDiscovery("codex", {
      candidates: [{ command: previous, source: "config", version: "0.200.0" }],
      selectedCommand: previous,
      selectedVersion: "0.200.0",
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const discover = vi.fn(async () => {
      await gate;
      return { candidates: [{ command: replacement, source: "config" as const,
        executable: true, selected: true, version: "0.201.0" }],
        selectedCommand: replacement, selectedSource: "config" as const };
    });
    const options = {
      configPath, configStore, env: {}, secretStore: new MemoryDesktopSecretStore(),
      codexDiscoveryCoordinator: { discover, invalidate: vi.fn(), resolve: vi.fn() },
    };
    const service = new DesktopSettingsService(options);
    const startup = service.refreshStartupDiscovery(issueProviderDiscoveryPermit("startup"));
    await expect(service.resolveCodexCommand()).resolves.toMatchObject({ command: previous });
    expect(service.isCodexDiscoveryPending()).toBe(false);
    release();
    await startup;
    await expect(service.resolveCodexCommand()).resolves.toMatchObject({ command: previous });
    expect(configStore.read("providers").codex.lastKnownGood?.selectedCommand).toBe(replacement);
    const snapshot = await service.readSettingsProjection();
    expect(snapshot.models.codex.discovery.selectedCommand).toBe(previous);
    expect(snapshot.models.codex.discovery.candidates.filter((candidate) => candidate.selected))
      .toEqual([expect.objectContaining({ command: previous, version: "0.200.0" })]);
    const nextService = new DesktopSettingsService(options);
    const nextStartup = nextService.refreshStartupDiscovery(issueProviderDiscoveryPermit("startup"));
    await expect(nextService.resolveCodexCommand()).resolves.toMatchObject({ command: replacement });
    await nextStartup;
    configStore.dispose();
  });

  it.each([
    ["Token Miser", "[experimental]\ntoken_miser_enabled = true\n"],
    ["PwrAgent Codex build", "[models.codex]\nmanaged_builds = true\n"],
  ])("waits for managed Codex instead of pinning an ordinary cache when %s is enabled", async (_setting, config) => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const ordinary = path.join(root, "ordinary-codex");
    fs.writeFileSync(ordinary, "fixture", { mode: 0o755 });
    fs.writeFileSync(configPath, config);
    const configStore = new DesktopConfigStore({ configPath });
    configStore.recordProviderDiscovery("codex", {
      candidates: [{ command: ordinary, source: "application", version: "0.153.4" }],
      selectedCommand: ordinary,
      selectedVersion: "0.153.4",
    });
    const runtime = {
      command: "/managed/codex",
      appServerCommand: "/managed/codex-app-server",
      codeModeHostCommand: "/managed/codex-code-mode-host",
      metadata: {
        asset: "bundle", checkedAt: 1, installedAt: 1,
        repository: "pwrdrvr/codex", schemaVersion: 1 as const,
        sha256: "a".repeat(64), tag: "pwragent-v0.200.0-pwragent.1",
        version: "0.200.0-pwragent.1",
      },
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const ensureManaged = vi.fn(async () => {
      await gate;
      return runtime;
    });
    const retain = vi.fn(async () => undefined);
    const discover = vi.fn(async (command?: string) => ({
      candidates: [{ command: command!, source: "config" as const,
        executable: true, selected: true, version: runtime.metadata.version }],
      selectedCommand: command,
    }));
    const service = new DesktopSettingsService({
      configPath, configStore, env: {}, secretStore: new MemoryDesktopSecretStore(),
      ensureManagedCodexRuntime: ensureManaged,
      retainCachedCodexCommand: retain,
      codexDiscoveryCoordinator: { discover, invalidate: vi.fn(), resolve: vi.fn() },
    });
    // A selection-change callback resolves the executable re-entrantly, just
    // as the backend registry does when it opens the app-server transport.
    const launched: string[] = [];
    const stop = service.watchManagedCodexRuntime(async () => {
      launched.push((await service.resolveCodexCommand()).command);
    });
    const startup = service.refreshStartupDiscovery(issueProviderDiscoveryPermit("startup"));
    const resolved = service.resolveCodexCommand();
    try {
      await vi.waitFor(() => expect(ensureManaged).toHaveBeenCalledOnce());
      expect(retain).not.toHaveBeenCalled();
      expect(service.isCodexDiscoveryPending()).toBe(true);
      release();
      await expect(resolved).resolves.toMatchObject({ command: runtime.command });
      await startup;
      expect(launched).toEqual([runtime.command]);
      await expect(service.resolveCodexCommand()).resolves.toMatchObject({ command: runtime.command });
      expect(configStore.read("providers").codex.lastKnownGood?.selectedCommand)
        .toBe(runtime.command);
      const snapshot = await service.readSettingsProjection();
      expect(snapshot.models.codex.discovery.selectedCommand).toBe(runtime.command);
    } finally {
      release();
      await startup;
      stop();
      configStore.dispose();
    }
  });

  it("allows an ordinary startup fallback after managed Codex installation fails", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const ordinary = path.join(root, "ordinary-codex");
    fs.writeFileSync(ordinary, "fixture", { mode: 0o755 });
    fs.writeFileSync(configPath, "[experimental]\ntoken_miser_enabled = true\n");
    const configStore = new DesktopConfigStore({ configPath });
    const candidate = { command: ordinary, source: "application" as const, version: "0.153.4" };
    configStore.recordProviderDiscovery("codex", {
      candidates: [candidate], selectedCommand: ordinary, selectedVersion: candidate.version,
    });
    const retain = vi.fn(async () => undefined);
    const service = new DesktopSettingsService({
      configPath, configStore, env: {}, secretStore: new MemoryDesktopSecretStore(),
      ensureManagedCodexRuntime: vi.fn(async () => { throw new Error("offline"); }),
      retainCachedCodexCommand: retain,
      codexDiscoveryCoordinator: {
        discover: vi.fn(async () => ({
          candidates: [{ ...candidate, executable: true, selected: true }],
          selectedCommand: ordinary,
        })),
        invalidate: vi.fn(), resolve: vi.fn(),
      },
    });
    try {
      const startup = service.refreshStartupDiscovery(issueProviderDiscoveryPermit("startup"));
      const resolved = service.resolveCodexCommand();
      await startup;
      await expect(resolved).resolves.toMatchObject({ command: ordinary });
      expect(retain).not.toHaveBeenCalled();
      expect(service.isCodexDiscoveryPending()).toBe(false);
      const snapshot = await service.readSettingsProjection();
      expect(snapshot.runtime.tokenMiser?.managedCodex)
        .toMatchObject({ state: "unavailable", reason: "offline" });
    } finally {
      configStore.dispose();
    }
  });

  it.each([false, undefined])("rejects a cached managed Codex when Token Miser is %s", async (enabled) => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    if (enabled !== undefined) {
      fs.writeFileSync(configPath, "[experimental]\ntoken_miser_enabled = false\n");
    }
    const managed = path.join(process.env.PWRAGENT_HOME!, "agents", "codex", "versions", "pwragent-v0.149.0-pwragent.2", "codex");
    fs.mkdirSync(path.dirname(managed), { recursive: true });
    fs.writeFileSync(managed, "fixture", { mode: 0o755 });
    const configStore = new DesktopConfigStore({ configPath });
    configStore.recordProviderDiscovery("codex", {
      candidates: [{ command: managed, source: "config", version: "0.149.0-pwragent.2" }],
      selectedCommand: managed,
      selectedVersion: "0.149.0-pwragent.2",
    });
    const retain = vi.fn(async () => undefined);
    const service = new DesktopSettingsService({
      configPath, configStore, env: {}, secretStore: new MemoryDesktopSecretStore(),
      retainCachedCodexCommand: retain,
      codexDiscoveryCoordinator: {
        discover: vi.fn(async () => ({
          candidates: [{ command: "/ordinary/codex", source: "path" as const,
            executable: true, selected: true, version: "0.153.4" }],
          selectedCommand: "/ordinary/codex",
        })),
        invalidate: vi.fn(), resolve: vi.fn(),
      },
    });
    try {
      await service.refreshStartupDiscovery(issueProviderDiscoveryPermit("startup"));
      await expect(service.resolveCodexCommand()).resolves.toMatchObject({ command: "/ordinary/codex" });
      expect(retain).not.toHaveBeenCalled();
    } finally {
      configStore.dispose();
      fs.rmSync(managed, { force: true });
    }
  });

  it("clears the session pin before explicit Token Miser enable and disable callbacks", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const ordinary = path.join(root, "ordinary-codex");
    fs.writeFileSync(ordinary, "fixture", { mode: 0o755 });
    fs.writeFileSync(configPath, `[models.codex]\npath = ${JSON.stringify(ordinary)}\n`);
    const configStore = new DesktopConfigStore({ configPath });
    const candidate = { command: ordinary, source: "config" as const, version: "0.200.0" };
    configStore.recordProviderDiscovery("codex", {
      candidates: [candidate], selectedCommand: ordinary, selectedVersion: candidate.version,
    });
    const runtime = {
      command: "/managed/codex", appServerCommand: "/managed/codex-app-server", codeModeHostCommand: "/managed/codex-code-mode-host",
      metadata: { asset: "bundle", checkedAt: 1, installedAt: 1, repository: "pwrdrvr/codex", schemaVersion: 1,
        sha256: "a".repeat(64), tag: "pwragent-v0.200.0-pwragent.1", version: "0.200.0-pwragent.1" },
    };
    const service = new DesktopSettingsService({
      configPath, configStore, env: {}, secretStore: new MemoryDesktopSecretStore(),
      ensureManagedCodexRuntime: vi.fn(async () => runtime),
      codexDiscoveryCoordinator: { discover: vi.fn(async () => ({
        candidates: [{ ...candidate, selected: true, executable: true }], selectedCommand: ordinary,
      })), invalidate: vi.fn(), resolve: vi.fn() },
    });
    await service.refreshStartupDiscovery(issueProviderDiscoveryPermit("startup"));
    await expect(service.resolveCodexCommand()).resolves.toMatchObject({ command: ordinary });
    const selected: string[] = [];
    const stop = service.watchManagedCodexRuntime(async () => {
      selected.push((await service.resolveCodexCommand()).command);
    });
    await service.writeConfigPatchTargeted({ experimental: { tokenMiserEnabled: true } },
      issueProviderDiscoveryPermit("settings-user-action"));
    expect(selected).toEqual([runtime.command]);
    await service.writeConfigPatchTargeted({ experimental: { tokenMiserEnabled: false } });
    expect(selected).toEqual([runtime.command, ordinary]);
    stop();
    configStore.dispose();
  });

  it.each(["invalid bundle", "EACCES retaining runtime"])("recovers from rejected cached selection: %s", async (reason) => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const previous = path.join(root, "previous-codex");
    fs.writeFileSync(previous, "fixture", { mode: 0o755 });
    const configStore = new DesktopConfigStore({ configPath });
    configStore.recordProviderDiscovery("codex", {
      candidates: [{ command: previous, source: "config", version: "0.200.0" }],
      selectedCommand: previous, selectedVersion: "0.200.0",
    });
    let reject!: (error: Error) => void;
    const validation = new Promise<void>((_resolve, fail) => { reject = fail; });
    const retain = vi.fn(() => validation);
    const discover = vi.fn(async () => ({
      candidates: [{ command: "/replacement/codex", source: "config" as const, executable: true, selected: true }],
      selectedCommand: "/replacement/codex",
    }));
    const service = new DesktopSettingsService({
      configPath, configStore, env: {}, secretStore: new MemoryDesktopSecretStore(),
      retainCachedCodexCommand: retain,
      codexDiscoveryCoordinator: { discover, invalidate: vi.fn(), resolve: vi.fn() },
    });
    const startup = service.refreshStartupDiscovery(issueProviderDiscoveryPermit("startup"));
    let resolved = false;
    const selection = service.resolveCodexCommand().then((value) => { resolved = true; return value; });
    await vi.waitFor(() => expect(retain).toHaveBeenCalledOnce());
    expect(resolved).toBe(false);
    expect(discover).not.toHaveBeenCalled();
    reject(new Error(reason));
    await startup;
    await expect(selection).resolves.toMatchObject({ command: "/replacement/codex" });
    await service.refreshCodexDiscovery(issueProviderDiscoveryPermit("settings-user-action"));
    expect(discover).toHaveBeenCalledTimes(2);
    configStore.dispose();
  });

  it("waits for the in-flight startup discovery instead of reporting no executable", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    fs.writeFileSync(configPath, [
      "[models.codex]",
      'path = "/operator/codex"',
      "",
    ].join("\n"));
    let releaseDiscovery: (() => void) | undefined;
    const discoveryGate = new Promise<void>((resolve) => {
      releaseDiscovery = resolve;
    });
    const discover = vi.fn(async (configuredCommand?: string) => {
      await discoveryGate;
      const command = configuredCommand ?? "/operator/codex";
      return {
        candidates: [{
          command,
          executable: true,
          selected: true,
          source: "config" as const,
        }],
        selectedCommand: command,
        selectedSource: "config" as const,
      };
    });
    const service = new DesktopSettingsService({
      codexDiscoveryCoordinator: {
        discover,
        invalidate: vi.fn(),
        resolve: vi.fn(),
      },
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    // The durable last-known-good this resolver reads first is empty for the
    // whole window between process start and the first published discovery —
    // several seconds when a managed runtime has to be verified. Callers that
    // land inside it (the boot Token Miser probe, archived binding cleanup)
    // used to be told to "Refresh Codex in Settings" for a Codex that was
    // about to resolve normally, which also left Token Miser recorded as
    // unavailable for the rest of the session.
    expect(service.isCodexDiscoveryPending()).toBe(true);
    const startupDiscovery = service.refreshStartupDiscovery(
      issueProviderDiscoveryPermit("startup"),
    );
    const resolved = service.resolveCodexCommand();
    expect(service.isCodexDiscoveryPending()).toBe(true);

    releaseDiscovery?.();
    await startupDiscovery;

    await expect(resolved).resolves.toMatchObject({
      command: "/operator/codex",
      source: "config",
    });
    expect(service.isCodexDiscoveryPending()).toBe(false);
  });

  it("keeps Codex discovery pending until the selection is published", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    fs.writeFileSync(configPath, [
      "[experimental]",
      "token_miser_enabled = true",
      "",
    ].join("\n"));
    let releaseDiscovery: (() => void) | undefined;
    const discoveryGate = new Promise<void>((resolve) => {
      releaseDiscovery = resolve;
    });
    const service = new DesktopSettingsService({
      codexDiscoveryCoordinator: {
        discover: vi.fn(async (configuredCommand?: string) => {
          await discoveryGate;
          const command = configuredCommand ?? "/managed/codex";
          return {
            candidates: [{
              command,
              executable: true,
              selected: true,
              source: "config" as const,
            }],
            selectedCommand: command,
            selectedSource: "config" as const,
          };
        }),
        invalidate: vi.fn(),
        resolve: vi.fn(),
      },
      configPath,
      ensureManagedCodexRuntime: vi.fn(async () => ({
        appServerCommand: "/managed/codex-app-server",
        codeModeHostCommand: "/managed/codex-code-mode-host",
        command: "/managed/codex",
        metadata: {
          asset: "pwragent-codex-0.200.0-pwragent.1-linux-x86_64.tar.gz",
          checkedAt: 1,
          installedAt: 1,
          repository: "pwrdrvr/codex",
          schemaVersion: 1,
          sha256: "a".repeat(64),
          tag: "pwragent-v0.200.0-pwragent.1",
          version: "0.200.0-pwragent.1",
        },
      })),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const startupDiscovery = service.refreshStartupDiscovery(
      issueProviderDiscoveryPermit("startup"),
    );
    // Yield past `resolveManagedCodexRuntime`, which assigns the managed
    // runtime long before `recordProviderDiscovery` publishes lastKnownGood.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // The backend summary derives `available` from the published
    // lastKnownGood, so a pending signal that answered from the managed
    // runtime instead dropped mid-discovery and left the summary reading as a
    // settled "no provider" — the exact window this flag exists to cover.
    expect(service.isCodexDiscoveryPending()).toBe(true);

    releaseDiscovery?.();
    await startupDiscovery;
    expect(service.isCodexDiscoveryPending()).toBe(false);
  });

  it("stops reporting Codex discovery pending when startup will never run one", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    fs.writeFileSync(configPath, "");
    const service = new DesktopSettingsService({
      codexDiscoveryCoordinator: {
        discover: vi.fn(),
        invalidate: vi.fn(),
        resolve: vi.fn(),
      },
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect(service.isCodexDiscoveryPending()).toBe(true);
    // A bootstrap or onboarding-incomplete boot never requests startup
    // discovery and nothing re-requests it when the wizard finishes in the
    // same process, so without this the flag would never clear and every
    // consumer would wait for an answer that was never scheduled.
    service.markStartupCodexDiscoverySkipped();
    expect(service.isCodexDiscoveryPending()).toBe(false);
  });

  it("stops reporting Codex discovery pending once an attempt found nothing", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    fs.writeFileSync(configPath, "");
    const service = new DesktopSettingsService({
      codexDiscoveryCoordinator: {
        discover: vi.fn(async () => {
          throw new Error("no codex on this machine");
        }),
        invalidate: vi.fn(),
        resolve: vi.fn(),
      },
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect(service.isCodexDiscoveryPending()).toBe(true);
    await service.refreshStartupDiscovery(
      issueProviderDiscoveryPermit("startup"),
    );

    // A discovery that ran and found nothing is a real answer. Reporting it as
    // still pending would leave a startup surface waiting forever for one.
    expect(service.isCodexDiscoveryPending()).toBe(false);
    await expect(service.resolveCodexCommand()).rejects.toThrow(
      "Check again under Setup in Settings → Codex",
    );
  });

  it("returns to ordinary Codex discovery without checking managed releases when disabled", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, [
      "[experimental]",
      "token_miser_enabled = true",
      "",
      "[models.codex]",
      'path = "/operator/codex"',
      "",
    ].join("\n"));
    const ensureManaged = vi.fn(async () => ({
      appServerCommand: "/managed/codex-app-server",
      codeModeHostCommand: "/managed/codex-code-mode-host",
      command: "/managed/codex",
      metadata: {
        asset: "pwragent-codex-0.200.0-pwragent.1-linux-x86_64.tar.gz",
        checkedAt: 1,
        installedAt: 1,
        repository: "pwrdrvr/codex",
        schemaVersion: 1,
        sha256: "a".repeat(64),
        tag: "pwragent-v0.200.0-pwragent.1",
        version: "0.200.0-pwragent.1",
      },
    }));
    const discover = vi.fn(async (configuredCommand?: string) => ({
      candidates: configuredCommand
        ? [{
            command: configuredCommand,
            executable: true,
            selected: true,
            source: "config" as const,
          }]
        : [],
      ...(configuredCommand
        ? {
            selectedCommand: configuredCommand,
            selectedSource: "config" as const,
          }
        : {}),
    }));
    const service = new DesktopSettingsService({
      codexDiscoveryCoordinator: {
        discover,
        invalidate: vi.fn(),
        resolve: vi.fn(async (command) => ({
          command: command ?? "/path/codex",
          source: command ? "config" as const : "path" as const,
          version: "0.999.0",
        })),
      },
      configPath,
      ensureManagedCodexRuntime: ensureManaged,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    await service.refreshStartupDiscovery(
      issueProviderDiscoveryPermit("startup"),
    );
    await expect(service.resolveCodexCommand()).resolves.toMatchObject({
      command: "/managed/codex",
    });
    ensureManaged.mockClear();

    await service.writeConfigPatchTargeted(
      { experimental: { tokenMiserEnabled: false } },
      issueProviderDiscoveryPermit("settings-user-action"),
    );
    await expect(service.resolveCodexCommand()).resolves.toMatchObject({
      command: "/operator/codex",
    });
    expect(ensureManaged).not.toHaveBeenCalled();
    expect(discover).toHaveBeenLastCalledWith("/operator/codex", {
      allowStaleSuccess: false,
      force: true,
      signal: expect.any(AbortSignal),
    });
  });

  it("never polls managed Codex from the passive runtime observer", async () => {
    vi.useFakeTimers();
    try {
      const configPath = path.join(createTempRoot(), "config.toml");
      const ensureManaged = vi.fn(async () => ({
        appServerCommand: "/managed/codex-app-server",
        codeModeHostCommand: "/managed/codex-code-mode-host",
        command: "/managed/codex",
        metadata: {
          asset: "pwragent-codex-0.200.0-pwragent.1-linux-x86_64.tar.gz",
          checkedAt: 1,
          installedAt: 1,
          repository: "pwrdrvr/codex",
          schemaVersion: 1 as const,
          sha256: "a".repeat(64),
          tag: "pwragent-v0.200.0-pwragent.1",
          version: "0.200.0-pwragent.1",
        },
      }));
      const service = new DesktopSettingsService({
        codexDiscoveryCoordinator: {
          discover: vi.fn(async () => ({ candidates: [] })),
          invalidate: vi.fn(),
          resolve: vi.fn(async () => ({
            command: "/path/codex",
            source: "path" as const,
          })),
        },
        configPath,
        ensureManagedCodexRuntime: ensureManaged,
        env: {},
        secretStore: new MemoryDesktopSecretStore(),
      });
      const changes = vi.fn();
      const stop = service.watchManagedCodexRuntime(changes, {
        intervalMs: 1_000,
      });

      await vi.advanceTimersByTimeAsync(3_000);
      expect(ensureManaged).not.toHaveBeenCalled();

      await service.writeConfigPatchTargeted(
        { experimental: { tokenMiserEnabled: true } },
        issueProviderDiscoveryPermit("settings-user-action"),
      );
      expect(changes).toHaveBeenCalledWith(expect.objectContaining({
        enabled: true,
        reason: "availability",
      }));
      ensureManaged.mockClear();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(ensureManaged).not.toHaveBeenCalled();

      await service.writeConfigPatchTargeted({
        experimental: { tokenMiserEnabled: false },
      });
      expect(changes).toHaveBeenCalledWith({
        enabled: false,
        reason: "availability",
      });
      ensureManaged.mockClear();

      await vi.advanceTimersByTimeAsync(3_000);
      expect(ensureManaged).not.toHaveBeenCalled();
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("announces managed Codex recovery only after an admitted refresh", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    fs.writeFileSync(configPath, [
      "[experimental]",
      "token_miser_enabled = true",
      "",
    ].join("\n"));
    const runtime = {
      appServerCommand: "/managed/codex-app-server",
      codeModeHostCommand: "/managed/codex-code-mode-host",
      command: "/managed/codex",
      metadata: {
        asset: "pwragent-codex-0.200.0-pwragent.1-linux-x86_64.tar.gz",
        checkedAt: 1,
        installedAt: 1,
        repository: "pwrdrvr/codex",
        schemaVersion: 1 as const,
        sha256: "a".repeat(64),
        tag: "pwragent-v0.200.0-pwragent.1",
        version: "0.200.0-pwragent.1",
      },
    };
    const ensureManaged = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(runtime);
    const service = new DesktopSettingsService({
      codexDiscoveryCoordinator: {
        discover: vi.fn(async () => ({ candidates: [] })),
        invalidate: vi.fn(),
        resolve: vi.fn(async () => ({
          command: "/path/codex",
          source: "path" as const,
        })),
      },
      configPath,
      ensureManagedCodexRuntime: ensureManaged,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    const changes = vi.fn();
    const stop = service.watchManagedCodexRuntime(changes);

    await service.refreshStartupDiscovery(
      issueProviderDiscoveryPermit("startup"),
    );
    expect(changes).not.toHaveBeenCalled();
    await service.refreshCodexDiscovery(
      issueProviderDiscoveryPermit("settings-user-action"),
    );

    expect(changes).toHaveBeenCalledWith({
      enabled: true,
      reason: "update",
      runtime,
    });
    stop();
  });

  it("does not announce an unchanged durable managed runtime at startup", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, [
      "[experimental]",
      "token_miser_enabled = true",
      "",
    ].join("\n"));
    const runtime = {
      appServerCommand: "/managed/codex-app-server",
      codeModeHostCommand: "/managed/codex-code-mode-host",
      command: "/managed/codex",
      metadata: {
        asset: "pwragent-codex-0.200.0-pwragent.1-test.tar.gz",
        checkedAt: 1,
        installedAt: 1,
        repository: "pwrdrvr/codex",
        schemaVersion: 1 as const,
        sha256: "a".repeat(64),
        tag: "pwragent-v0.200.0-pwragent.1",
        version: "0.200.0-pwragent.1",
      },
    };
    const configStore = new DesktopConfigStore({ configPath });
    configStore.recordProviderDiscovery("codex", {
      candidates: [{
        command: runtime.command,
        source: "config",
        version: runtime.metadata.version,
      }],
      selectedCommand: runtime.command,
      selectedVersion: runtime.metadata.version,
    });
    const service = new DesktopSettingsService({
      codexDiscoveryCoordinator: {
        discover: vi.fn(async () => ({
          candidates: [{
            command: runtime.command,
            executable: true,
            selected: true,
            source: "config" as const,
            version: runtime.metadata.version,
          }],
          selectedCommand: runtime.command,
          selectedSource: "config" as const,
        })),
        invalidate: vi.fn(),
        resolve: vi.fn(async () => ({
          command: runtime.command,
          source: "config" as const,
          version: runtime.metadata.version,
        })),
      },
      configPath,
      configStore,
      ensureManagedCodexRuntime: vi.fn(async () => runtime),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    const changes = vi.fn();
    const stop = service.watchManagedCodexRuntime(changes);

    await service.refreshStartupDiscovery(
      issueProviderDiscoveryPermit("startup"),
    );

    expect(changes).not.toHaveBeenCalled();
    await expect(service.resolveCodexCommand()).resolves.toMatchObject({
      command: runtime.command,
    });
    stop();
    configStore.dispose();
  });

  it.each([
    { installation: "already installed", background: false, switchTrack: false },
    { installation: "installed in the background", background: true, switchTrack: false },
    { installation: "installed after a track switch", background: true, switchTrack: true },
  ])(
    "uses the current managed track when a Prerelease build is $installation",
    async ({ background, switchTrack }) => {
      const configPath = path.join(createTempRoot(), "config.toml");
      fs.writeFileSync(configPath, [
        "[models.codex]",
        "managed_builds = true",
        'managed_build_channel = "prerelease"',
        "",
      ].join("\n"));
      const makeRuntime = (version: string, channel: "latest" | "prerelease"): ManagedCodexRuntime => {
        const tag = `pwragent-v${version}`;
        const root = path.join(process.env.PWRAGENT_HOME!, "agents", "codex", "versions", tag);
        return {
          appServerCommand: path.join(root, "codex-app-server"),
          codeModeHostCommand: path.join(root, "codex-code-mode-host"),
          command: path.join(root, "codex"),
          metadata: {
            asset: `pwragent-codex-${version}-test.tar.gz`,
            channel,
            checkedAt: 1,
            installedAt: 1,
            repository: "pwrdrvr/codex",
            schemaVersion: 1,
            sha256: "a".repeat(64),
            tag,
            version,
          },
        };
      };
      const previous = makeRuntime("0.163.0-pwragent.1", "latest");
      const update = makeRuntime("0.171.0-pwragent.5", "prerelease");
      fs.mkdirSync(path.dirname(previous.command), { recursive: true });
      fs.writeFileSync(previous.command, "fixture", { mode: 0o755 });
      const configStore = new DesktopConfigStore({ configPath });
      configStore.recordProviderDiscovery("codex", {
        candidates: [{ command: previous.command, source: "config", version: previous.metadata.version }],
        selectedCommand: previous.command,
        selectedVersion: previous.metadata.version,
      });
      const discover = vi.fn(async (command?: string) => {
        const runtime = command === update.command ? update : previous;
        return {
          candidates: [{
            command: runtime.command, source: "config" as const,
            executable: true, selected: true, version: runtime.metadata.version,
          }],
          selectedCommand: runtime.command,
        };
      });
      let finishUpdate: ((runtime: ManagedCodexRuntime) => Promise<void>) | undefined;
      const firstInstall = Promise.withResolvers<ManagedCodexRuntime>();
      const ensureManaged = vi.fn(async (options: {
        onBackgroundUpdate?: (runtime: ManagedCodexRuntime) => Promise<void>;
      }) => {
        finishUpdate = options.onBackgroundUpdate;
        return await firstInstall.promise;
      });
      const service = new DesktopSettingsService({
        configPath, configStore, env: {}, secretStore: new MemoryDesktopSecretStore(),
        ensureManagedCodexRuntime: ensureManaged,
        retainCachedCodexCommand: vi.fn(async () => undefined),
        codexDiscoveryCoordinator: { discover, invalidate: vi.fn(), resolve: vi.fn() },
      });
      const changes = vi.fn(async () => (await service.resolveCodexCommand()).command);
      const stop = service.watchManagedCodexRuntime(changes);
      try {
        const startup = service.refreshStartupDiscovery(issueProviderDiscoveryPermit("startup"));
        await expect(service.resolveCodexCommand()).resolves.toMatchObject({ command: previous.command });
        firstInstall.resolve(background ? previous : update);
        await startup;
        expect(ensureManaged).toHaveBeenCalledWith(expect.objectContaining({
          channel: "prerelease",
          checkMode: "ttl",
        }));
        if (background) {
          await expect(service.resolveCodexCommand()).resolves.toMatchObject({ command: previous.command });
          const completeStartupUpdate = finishUpdate;
          if (switchTrack) {
            await service.writeConfigPatchTargeted(
              { models: { codex: { managedBuildChannel: "latest" } } },
              issueProviderDiscoveryPermit("settings-user-action"),
            );
          }
          await completeStartupUpdate?.(update);
        }

        const expected = switchTrack ? previous : update;
        await expect(service.resolveCodexCommand()).resolves.toMatchObject({ command: expected.command });
        if (switchTrack) {
          expect(changes).not.toHaveBeenCalled();
        } else {
          expect(changes).toHaveBeenCalledExactlyOnceWith({ enabled: true, reason: "update", runtime: update });
          await expect(changes.mock.results[0]?.value).resolves.toBe(update.command);
        }
        const snapshot = await service.readSettingsProjection();
        expect(snapshot.runtime.tokenMiser?.managedCodex).toMatchObject({ version: expected.metadata.version });
        expect(snapshot.models.codex.discovery.selectedCommand).toBe(expected.command);
        expect(configStore.read("providers").codex.lastKnownGood?.selectedCommand).toBe(expected.command);
      } finally {
        stop();
        configStore.dispose();
        fs.rmSync(previous.command, { force: true });
      }
    },
  );

  it("does not start a managed Codex update from a passive observer", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    fs.writeFileSync(configPath, [
      "[experimental]",
      "token_miser_enabled = true",
      "",
    ].join("\n"));
    const ensureManaged = vi.fn();
    const service = new DesktopSettingsService({
      codexDiscoveryCoordinator: {
        discover: vi.fn(async () => ({ candidates: [] })),
        invalidate: vi.fn(),
        resolve: vi.fn(async () => ({
          command: "/path/codex",
          source: "path" as const,
        })),
      },
      configPath,
      ensureManagedCodexRuntime: ensureManaged,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    const changes = vi.fn();
    const stop = service.watchManagedCodexRuntime(changes);
    await Promise.resolve();
    expect(ensureManaged).not.toHaveBeenCalled();

    await service.writeConfigPatchTargeted({
      experimental: { tokenMiserEnabled: false },
    });

    expect(ensureManaged).not.toHaveBeenCalled();
    expect(changes).toHaveBeenCalledWith({
      enabled: false,
      reason: "availability",
    });
    expect(changes).not.toHaveBeenCalledWith(expect.objectContaining({
      reason: "update",
    }));
    stop();
  });

  it("waits for an idle managed Codex switch before returning the enabled snapshot", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    const managedRuntime = {
      appServerCommand: "/managed/codex-app-server",
      codeModeHostCommand: "/managed/codex-code-mode-host",
      command: "/managed/codex",
      metadata: {
        asset: "pwragent-codex-0.200.0-pwragent.1-linux-x86_64.tar.gz",
        checkedAt: 1,
        installedAt: 1,
        repository: "pwrdrvr/codex",
        schemaVersion: 1 as const,
        sha256: "a".repeat(64),
        tag: "pwragent-v0.200.0-pwragent.1",
        version: "0.200.0-pwragent.1",
      },
    };
    const onManagedCodexRuntimeSwitchComplete = vi.fn();
    const service = new DesktopSettingsService({
      codexDiscoveryCoordinator: {
        discover: vi.fn(async () => ({ candidates: [] })),
        invalidate: vi.fn(),
        resolve: vi.fn(async () => ({
          command: "/path/codex",
          source: "path" as const,
        })),
      },
      configPath,
      ensureManagedCodexRuntime: vi.fn(async () => managedRuntime),
      env: {},
      onManagedCodexRuntimeSwitchComplete,
      secretStore: new MemoryDesktopSecretStore(),
    });
    let finishSwitch: (() => void) | undefined;
    const selectionChanged = vi.fn(() => new Promise<void>((resolve) => {
      finishSwitch = resolve;
    }));
    const stop = service.watchManagedCodexRuntime(selectionChanged);

    let writeSettled = false;
    const write = service.writeConfigPatchTargeted(
      { experimental: { tokenMiserEnabled: true } },
      issueProviderDiscoveryPermit("settings-user-action"),
    ).then(async () => {
      writeSettled = true;
      return await service.readSettingsProjection();
    });
    await vi.waitFor(() => expect(selectionChanged).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true, reason: "availability" }),
    ));
    expect(writeSettled).toBe(false);

    service.markManagedCodexRuntimeSwitchComplete();
    expect(onManagedCodexRuntimeSwitchComplete).toHaveBeenCalledOnce();
    finishSwitch?.();
    await expect(write).resolves.toMatchObject({
      runtime: {
        tokenMiser: {
          managedCodex: {
            state: "ready",
            version: "0.200.0-pwragent.1",
            checkedAt: 1,
          },
        },
      },
    });
    stop();
  });

  it("installs the managed Codex track an operator switches to", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    fs.writeFileSync(configPath, [
      "[models.codex]",
      "managed_builds = true",
      "",
    ].join("\n"));
    const managedRuntime = (tag: string, channel: "latest" | "prerelease") => ({
      appServerCommand: `/managed/${tag}/codex-app-server`,
      codeModeHostCommand: `/managed/${tag}/codex-code-mode-host`,
      command: `/managed/${tag}/codex`,
      metadata: {
        asset: `pwragent-codex-${tag.slice("pwragent-v".length)}-linux-x86_64.tar.gz`,
        channel,
        checkedAt: 1,
        installedAt: 1,
        latestTag: "pwragent-v0.200.0-pwragent.1",
        prereleaseTag: "pwragent-v0.201.0-pwragent.1",
        repository: "pwrdrvr/codex",
        schemaVersion: 1 as const,
        sha256: "a".repeat(64),
        tag,
        version: tag.slice("pwragent-v".length),
      },
    });
    const latest = managedRuntime("pwragent-v0.200.0-pwragent.1", "latest");
    const prerelease = managedRuntime(
      "pwragent-v0.201.0-pwragent.1",
      "prerelease",
    );
    const ensureManaged = vi.fn(
      async (options: { channel: "latest" | "prerelease" }) =>
        options.channel === "prerelease" ? prerelease : latest,
    );
    const service = new DesktopSettingsService({
      codexDiscoveryCoordinator: {
        discover: vi.fn(async () => ({ candidates: [] })),
        invalidate: vi.fn(),
        resolve: vi.fn(async () => ({
          command: "/path/codex",
          source: "path" as const,
        })),
      },
      configPath,
      ensureManagedCodexRuntime: ensureManaged,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    await service.refreshCodexDiscovery(
      issueProviderDiscoveryPermit("settings-user-action"),
    );
    // Latest is the default: nobody inherits a build published for testing.
    expect(ensureManaged).toHaveBeenLastCalledWith(
      expect.objectContaining({ channel: "latest", checkMode: "force" }),
    );
    const before = await service.readSettingsProjection();
    expect(before.models.codex.managedBuildChannel).toEqual({
      value: "latest",
      source: "default",
    });
    const changes = vi.fn();
    const stop = service.watchManagedCodexRuntime(changes);

    await service.writeConfigPatchTargeted(
      { models: { codex: { managedBuildChannel: "prerelease" } } },
      issueProviderDiscoveryPermit("settings-user-action"),
    );

    // The write does not wait out the 24-hour window: it checks the new track
    // and hands its build to the runtime before returning.
    expect(ensureManaged).toHaveBeenLastCalledWith(
      expect.objectContaining({ channel: "prerelease", checkMode: "force" }),
    );
    expect(changes).toHaveBeenCalledWith({
      enabled: true,
      reason: "update",
      runtime: prerelease,
    });
    expect(fs.readFileSync(configPath, "utf8")).toContain(
      'managed_build_channel = "prerelease"',
    );
    const after = await service.readSettingsProjection();
    expect(after.models.codex.managedBuildChannel).toEqual({
      value: "prerelease",
      source: "config",
    });
    expect(after.runtime.tokenMiser?.managedCodex).toMatchObject({
      version: "0.201.0-pwragent.1",
      latestTag: "pwragent-v0.200.0-pwragent.1",
      prereleaseTag: "pwragent-v0.201.0-pwragent.1",
    });
    stop();
  });

  it("installs the saved track when the PwrAgent Codex build is turned on", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    const ensureManaged = vi.fn(async () => ({
      appServerCommand: "/managed/codex-app-server",
      codeModeHostCommand: "/managed/codex-code-mode-host",
      command: "/managed/codex",
      metadata: {
        asset: "pwragent-codex-0.201.0-pwragent.1-linux-x86_64.tar.gz",
        checkedAt: 1,
        installedAt: 1,
        repository: "pwrdrvr/codex",
        schemaVersion: 1 as const,
        sha256: "a".repeat(64),
        tag: "pwragent-v0.201.0-pwragent.1",
        version: "0.201.0-pwragent.1",
      },
    }));
    const service = new DesktopSettingsService({
      codexDiscoveryCoordinator: {
        discover: vi.fn(async () => ({ candidates: [] })),
        invalidate: vi.fn(),
        resolve: vi.fn(async () => ({
          command: "/path/codex",
          source: "path" as const,
        })),
      },
      configPath,
      ensureManagedCodexRuntime: ensureManaged,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    await service.writeConfigPatchTargeted(
      {
        models: {
          codex: { managedBuilds: true, managedBuildChannel: "prerelease" },
        },
      },
      issueProviderDiscoveryPermit("settings-user-action"),
    );

    // One check, for the track this write saves rather than the default it
    // replaces, and no second check for the track change riding along.
    expect(ensureManaged).toHaveBeenCalledOnce();
    expect(ensureManaged).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "prerelease", checkMode: "force" }),
    );
  });

  it("does not install or announce updates from an ordinary settings read", async () => {
    vi.useFakeTimers();
    try {
      const configPath = path.join(createTempRoot(), "config.toml");
      fs.writeFileSync(configPath, [
        "[experimental]",
        "token_miser_enabled = true",
        "",
      ].join("\n"));
      const runtime = (version: string) => ({
        appServerCommand: `/managed/${version}/codex-app-server`,
        codeModeHostCommand: `/managed/${version}/codex-code-mode-host`,
        command: `/managed/${version}/codex`,
        metadata: {
          asset: `pwragent-codex-${version}-linux-x86_64.tar.gz`,
          checkedAt: 1,
          installedAt: 1,
          repository: "pwrdrvr/codex",
          schemaVersion: 1 as const,
          sha256: "a".repeat(64),
          tag: `pwragent-v${version}`,
          version,
        },
      });
      let selectedRuntime = runtime("0.200.0-pwragent.1");
      const ensureManaged = vi.fn(async () => selectedRuntime);
      const service = new DesktopSettingsService({
        codexDiscoveryCoordinator: {
          discover: vi.fn(async () => ({ candidates: [] })),
          invalidate: vi.fn(),
          resolve: vi.fn(async () => ({
            command: "/path/codex",
            source: "path" as const,
          })),
        },
        configPath,
        ensureManagedCodexRuntime: ensureManaged,
        env: {},
        secretStore: new MemoryDesktopSecretStore(),
      });
      const changes = vi.fn();
      await service.refreshStartupDiscovery(
        issueProviderDiscoveryPermit("startup"),
      );
      ensureManaged.mockClear();
      const stop = service.watchManagedCodexRuntime(changes, {
        intervalMs: 1_000,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(changes).not.toHaveBeenCalled();

      selectedRuntime = runtime("0.201.0-pwragent.1");
      await service.readSettingsProjection();
      changes.mockClear();
      await vi.advanceTimersByTimeAsync(1_000);

      expect(ensureManaged).not.toHaveBeenCalled();
      expect(changes).not.toHaveBeenCalled();
      await expect(service.readSettingsProjection()).resolves.toMatchObject({
        runtime: {
          tokenMiser: {
            managedCodex: {
              state: "pending-switch",
              version: "0.200.0-pwragent.1",
            },
          },
        },
      });
      service.markManagedCodexRuntimeSwitchComplete();
      await expect(service.readSettingsProjection()).resolves.toMatchObject({
        runtime: {
          tokenMiser: {
            managedCodex: { state: "ready" },
          },
        },
      });
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads and lazily mirrors the legacy general Token Miser opt-in", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, [
      "[general]",
      "token_miser_enabled = true",
      "untouched = \"keep\"",
    ].join("\n"));
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect((await service.readSettingsProjection()).experimental.tokenMiserEnabled).toEqual({
      value: true,
      source: "config",
    });

    await service.writeConfigPatchTargeted({
      experimental: { tokenMiserEnabled: false },
    });

    const contents = fs.readFileSync(configPath, "utf8");
    expect(contents).toContain(
      "# pwragent-legacy-settings key=token_miser_enabled shape=boolean used_through=1.1.0-alpha.1 kept_for_older_clients\ntoken_miser_enabled = false",
    );
    expect(contents).toContain("[experimental]\ntoken_miser_enabled = false");
    expect(contents).toContain("untouched = \"keep\"");
  });

  it("defaults a fresh profile to no spend alerts and preserves threshold-only settings", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect((await service.readSettingsProjection()).general.spendAlerts).toEqual({
      activeTurnSpendEnabled: { value: false, source: "default" },
      activeTurnSpendThresholdUsd: { value: 5, source: "default" },
      threadSpendEnabled: { value: false, source: "default" },
      threadSpendThresholdUsd: { value: 25, source: "default" },
    });

    await service.writeConfigPatchTargeted({
      general: {
        spendAlerts: {
          activeTurnSpendEnabled: false,
          activeTurnSpendThresholdUsd: 7.499,
          threadSpendThresholdUsd: 40,
        },
      },
    });

    expect(fs.readFileSync(configPath, "utf8")).toContain(
      "active_turn_spend_threshold_usd = 7.499",
    );
    expect(service.resolveSpendAlertPolicy()).toEqual({
      activeTurnSpendEnabled: false,
      activeTurnSpendThresholdUsd: 7.5,
      threadSpendEnabled: false,
      threadSpendThresholdUsd: 40,
    });
  });

  it.each([undefined, true, false])(
    "requires explicit thread spend opt-in in an existing profile (%s)",
    async (configured) => {
      const configPath = path.join(createTempRoot(), "config.toml");
      const initialToml = "[general.spend_alerts]\nthread_spend_threshold_usd = 40\n"
        + (configured === undefined ? "" : `thread_spend_enabled = ${configured}\n`);
      fs.writeFileSync(configPath, initialToml);
      const openProfile = () => new DesktopSettingsService({
        configPath,
        env: {},
        secretStore: new MemoryDesktopSecretStore(),
      });
      const service = openProfile();
      // Crossing a saved threshold only triggers a warning after explicit opt-in.
      const alertKinds = (profile: DesktopSettingsService) => detectUsageSpendAlerts({
        backend: "codex",
        policy: profile.resolveSpendAlertPolicy(),
        pricing: { lines: [], summaries: [] },
        threadId: "thread-estimated-spend",
        threadSpendMicros: 41_000_000,
        triggeredAlertIds: new Set(),
      }).map((alert) => alert.kind);

      expect(alertKinds(service)).toEqual(configured === true ? ["thread-spend"] : []);
      expect(service.resolveSpendAlertPolicy()).toMatchObject({
        threadSpendEnabled: configured === true,
        threadSpendThresholdUsd: 40,
      });
      expect((await service.readSettingsProjection()).general.spendAlerts.threadSpendEnabled).toEqual({
        value: configured === true,
        source: configured === undefined ? "default" : "config",
      });
      expect(fs.readFileSync(configPath, "utf8")).toBe(initialToml);

      const toggled = configured !== true;
      await service.writeConfigPatchTargeted({
        general: { spendAlerts: { threadSpendEnabled: toggled } },
      });

      const reopened = openProfile();
      expect(alertKinds(reopened)).toEqual(toggled ? ["thread-spend"] : []);
      expect(reopened.resolveSpendAlertPolicy()).toMatchObject({
        threadSpendEnabled: toggled,
        threadSpendThresholdUsd: 40,
      });
      expect((await reopened.readSettingsProjection()).general.spendAlerts.threadSpendEnabled).toEqual({
        value: toggled,
        source: "config",
      });
    },
  );

  it("defaults quit confirmation to enabled and persists overrides", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const initial = await service.readSettingsProjection();
    expect(initial.general.confirmQuitWithInProgressThreads).toEqual({
      value: true,
      source: "default",
    });
    expect(service.resolveConfirmQuitWithInProgressThreads()).toBe(true);

    await service.writeConfigPatchTargeted({
      general: {
        confirmQuitWithInProgressThreads: false,
      },
    });

    const saved = fs.readFileSync(configPath, "utf8");
    expect(saved).toContain("[general]");
    expect(saved).toContain("confirm_quit_with_in_progress_threads = false");
    expect(
      (await service.readSettingsProjection()).general.confirmQuitWithInProgressThreads,
    ).toEqual({
      value: false,
      source: "config",
    });
    expect(service.resolveConfirmQuitWithInProgressThreads()).toBe(false);
  });

  it("defaults the Attention end-of-turn promotion on and persists overrides", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const initial = await service.readSettingsProjection();
    expect(initial.general.attentionPromoteOnTurnEnd).toEqual({
      value: true,
      source: "default",
    });

    await service.writeConfigPatchTargeted({
      general: {
        attentionPromoteOnTurnEnd: false,
      },
    });

    const saved = fs.readFileSync(configPath, "utf8");
    expect(saved).toContain("[general]");
    expect(saved).toContain("attention_promote_on_turn_end = false");
    expect(
      (await service.readSettingsProjection()).general.attentionPromoteOnTurnEnd,
    ).toEqual({
      value: false,
      source: "config",
    });
  });

  it("defaults pinned threads on top and persists overrides", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect((await service.readSettingsProjection()).general.pinnedThreadsOnTop).toEqual({
      value: true,
      source: "default",
    });

    await service.writeConfigPatchTargeted({
      general: {
        pinnedThreadsOnTop: false,
      },
    });

    expect(fs.readFileSync(configPath, "utf8")).toContain("pinned_threads_on_top = false");
    expect((await service.readSettingsProjection()).general.pinnedThreadsOnTop).toEqual({
      value: false,
      source: "config",
    });
  });

  it("shows operator request notices by default and persists the opt-out", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    const service = new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });

    expect((await service.readSettingsProjection()).general.operatorRequestNotices).toEqual({ value: true, source: "default" });
    await service.writeConfigPatchTargeted({ general: { operatorRequestNotices: false } });

    expect(fs.readFileSync(configPath, "utf8")).toContain("operator_request_notices = false");
    expect((await service.readSettingsProjection()).general.operatorRequestNotices).toEqual({ value: false, source: "config" });
  });

  it("starts reviews with Auto-fix on by default and persists the opt-out", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect((await service.readSettingsProjection()).general.autoFixReviews).toEqual({
      value: true,
      source: "default",
    });

    await service.writeConfigPatchTargeted({
      general: {
        autoFixReviews: false,
      },
    });

    expect(fs.readFileSync(configPath, "utf8")).toContain("auto_fix_reviews = false");
    expect((await service.readSettingsProjection()).general.autoFixReviews).toEqual({
      value: false,
      source: "config",
    });
  });

  it("steers follow-ups by default and writes only a choice to queue", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    const read = async () => (await service.readSettingsProjection()).general.followUpBehavior;
    expect(await read()).toEqual({ value: "steer", source: "default" });

    await service.writeConfigPatchTargeted({ general: { followUpBehavior: "queue" } });
    expect(fs.readFileSync(configPath, "utf8")).toContain('follow_up_behavior = "queue"');
    expect(await read()).toEqual({ value: "queue", source: "config" });

    await service.writeConfigPatchTargeted({ general: { followUpBehavior: "steer" } });
    expect(fs.readFileSync(configPath, "utf8")).not.toContain("follow_up_behavior");
    expect(await read()).toEqual({ value: "steer", source: "default" });
  });

  it("reads a follow-up behavior it does not know as the default", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    fs.writeFileSync(configPath, '[general]\nfollow_up_behavior = "interrupt"\n');
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    expect((await service.readSettingsProjection()).general.followUpBehavior)
      .toEqual({ value: "steer", source: "default" });
  });

  it("passes setup variables to agents by default and persists the opt-out", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect((await service.readSettingsProjection()).general.passSetupVariablesToAgents).toEqual({
      value: true,
      source: "default",
    });
    expect(service.resolvePassSetupVariablesToAgents()).toBe(true);

    await service.writeConfigPatchTargeted({
      general: {
        passSetupVariablesToAgents: false,
      },
    });

    expect(fs.readFileSync(configPath, "utf8")).toContain("pass_setup_variables_to_agents = false");
    expect((await service.readSettingsProjection()).general.passSetupVariablesToAgents).toEqual({
      value: false,
      source: "config",
    });
    expect(service.resolvePassSetupVariablesToAgents()).toBe(false);
  });

  it("defaults HTML preview scripts off and persists the override", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect((await service.readSettingsProjection()).general.htmlPreviewRunScripts).toEqual({
      value: false,
      source: "default",
    });

    await service.writeConfigPatchTargeted({
      general: { htmlPreviewRunScripts: true },
    });

    expect(fs.readFileSync(configPath, "utf8")).toContain("html_preview_run_scripts = true");
    expect((await service.readSettingsProjection()).general.htmlPreviewRunScripts).toEqual({
      value: true,
      source: "config",
    });
  });

  it("defaults both interactive SVG preferences off and persists overrides", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const initial = await service.readSettingsProjection();
    expect(initial.general.interactiveSvgSkipNotice).toEqual({
      value: false,
      source: "default",
    });
    expect(initial.general.interactiveSvgAutoOpen).toEqual({
      value: false,
      source: "default",
    });

    await service.writeConfigPatchTargeted({
      general: {
        interactiveSvgSkipNotice: true,
        interactiveSvgAutoOpen: true,
      },
    });

    const saved = fs.readFileSync(configPath, "utf8");
    expect(saved).toContain("interactive_svg_skip_notice = true");
    expect(saved).toContain("interactive_svg_auto_open = true");
    const projected = await service.readSettingsProjection();
    expect(projected.general.interactiveSvgSkipNotice).toEqual({
      value: true,
      source: "config",
    });
    expect(projected.general.interactiveSvgAutoOpen).toEqual({
      value: true,
      source: "config",
    });
  });

  it("round-trips appearance through writeConfigPatch + readSettings + readBootstrapAppearance", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    // Fresh config: defaults everywhere. The bootstrap path (which the
    // BrowserWindow uses pre-mount) must agree with the service path
    // (which the renderer reads later via IPC) — they read the same
    // TOML, so any divergence here is a contract bug.
    const initialSettings = await service.readSettingsProjection();
    expect(initialSettings.general.appearance.theme).toEqual({
      value: "system",
      source: "default",
    });
    expect(initialSettings.general.appearance.density).toEqual({
      value: "mission-control",
      source: "default",
    });
    expect(readBootstrapAppearance(configPath)).toEqual({
      theme: "system",
      darkTheme: "tangerine-dark",
      lightTheme: "tangerine-light",
      density: "mission-control",
      sidebarTextSize: "md",
      transcriptTextSize: "md",
      calmMotion: false,
      fonts: DESKTOP_APPEARANCE_FONTS_DEFAULT,
    });

    // Write non-default values. The byte-preserving patch path should
    // create `[general.appearance]` with all three keys.
    await service.writeConfigPatchTargeted({
      general: {
        appearance: {
          theme: "light",
          darkTheme: "solarized-dark",
          lightTheme: "catppuccin-latte",
          themedDockIcon: false,
          terminalMinimumContrast: true,
          calmMotion: true,
          density: "compact",
          sidebarTextSize: "lg",
          contextMoon: "lunar-cycle",
          terminalDock: "right",
        },
      },
    });

    const writtenFile = fs.readFileSync(configPath, "utf8");
    expect(writtenFile).toContain("[general.appearance]");
    expect(writtenFile).toContain('theme = "light"');
    expect(writtenFile).toContain('dark_theme = "solarized-dark"');
    expect(writtenFile).toContain('light_theme = "catppuccin-latte"');
    expect(writtenFile).toContain("themed_dock_icon = false");
    expect(writtenFile).toContain("terminal_minimum_contrast = true");
    expect(writtenFile).toContain("calm_motion = true");
    expect(writtenFile).toContain('density = "compact"');
    expect(writtenFile).toContain('sidebar_text_size = "lg"');
    expect(writtenFile).toContain('context_moon = "lunar-cycle"');
    expect(writtenFile).toContain('terminal_dock = "right"');

    const afterWrite = await service.readSettingsProjection();
    expect(afterWrite.general.appearance.theme).toEqual({
      value: "light",
      source: "config",
    });
    expect(afterWrite.general.appearance.darkTheme).toEqual({
      value: "solarized-dark",
      source: "config",
    });
    expect(afterWrite.general.appearance.lightTheme).toEqual({
      value: "catppuccin-latte",
      source: "config",
    });
    expect(afterWrite.general.appearance.themedDockIcon).toEqual({
      value: false,
      source: "config",
    });
    expect(afterWrite.general.appearance.terminalMinimumContrast).toEqual({
      value: true,
      source: "config",
    });
    expect(afterWrite.general.appearance.calmMotion).toEqual({
      value: true,
      source: "config",
    });
    expect(afterWrite.general.appearance.density).toEqual({
      value: "compact",
      source: "config",
    });
    expect(afterWrite.general.appearance.sidebarTextSize).toEqual({
      value: "lg",
      source: "config",
    });
    expect(afterWrite.general.appearance.contextMoon).toEqual({
      value: "lunar-cycle",
      source: "config",
    });
    expect(afterWrite.general.appearance.terminalDock).toEqual({
      value: "right",
      source: "config",
    });
    expect(readBootstrapAppearance(configPath)).toEqual({
      theme: "light",
      darkTheme: "solarized-dark",
      lightTheme: "catppuccin-latte",
      density: "compact",
      sidebarTextSize: "lg",
      transcriptTextSize: "md",
      calmMotion: true,
      fonts: DESKTOP_APPEARANCE_FONTS_DEFAULT,
    });

    // Restore to defaults: the patch path should DELETE the keys
    // (defaults aren't written to disk) so the file stays minimal.
    await service.writeConfigPatchTargeted({
      general: {
        appearance: {
          theme: "system",
          darkTheme: "tangerine-dark",
          lightTheme: "tangerine-light",
          themedDockIcon: true,
          terminalMinimumContrast: false,
          calmMotion: false,
          density: "mission-control",
          sidebarTextSize: "md",
          contextMoon: "wax",
          terminalDock: "bottom",
        },
      },
    });

    const restoredFile = fs.readFileSync(configPath, "utf8");
    expect(restoredFile).not.toContain('theme = "');
    expect(restoredFile).not.toContain("dark_theme");
    expect(restoredFile).not.toContain("light_theme");
    expect(restoredFile).not.toContain("themed_dock_icon");
    expect(restoredFile).not.toContain("terminal_minimum_contrast");
    expect(restoredFile).not.toContain("calm_motion");
    expect(restoredFile).not.toContain('density = "');
    expect(restoredFile).not.toContain('sidebar_text_size = "');
    expect(restoredFile).not.toContain("context_moon");
    expect(restoredFile).not.toContain("terminal_dock");

    const afterRestore = await service.readSettingsProjection();
    expect(afterRestore.general.appearance.theme.source).toBe("default");
    expect(afterRestore.general.appearance.darkTheme.source).toBe("default");
    expect(afterRestore.general.appearance.lightTheme.source).toBe("default");
    expect(afterRestore.general.appearance.themedDockIcon).toEqual({
      value: true,
      source: "default",
    });
    expect(afterRestore.general.appearance.terminalMinimumContrast).toEqual({
      value: false,
      source: "default",
    });
    expect(afterRestore.general.appearance.contextMoon).toEqual({
      value: "wax",
      source: "default",
    });
    expect(afterRestore.general.appearance.terminalDock).toEqual({
      value: "bottom",
      source: "default",
    });
    expect(afterRestore.general.appearance.calmMotion).toEqual({
      value: false,
      source: "default",
    });
    expect(afterRestore.general.appearance.density.source).toBe("default");
    expect(afterRestore.general.appearance.sidebarTextSize.source).toBe(
      "default",
    );
    expect(readBootstrapAppearance(configPath)).toEqual({
      theme: "system",
      darkTheme: "tangerine-dark",
      lightTheme: "tangerine-light",
      density: "mission-control",
      sidebarTextSize: "md",
      transcriptTextSize: "md",
      calmMotion: false,
      fonts: DESKTOP_APPEARANCE_FONTS_DEFAULT,
    });
  });

  it("round-trips the font settings as flat keys and deletes each default", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const initial = await service.readSettingsProjection();
    expect(initial.general.appearance.fonts).toEqual({
      value: DESKTOP_APPEARANCE_FONTS_DEFAULT,
      source: "default",
    });

    const chosen = {
      interfaceFamily: "Fira Sans",
      interfaceWeight: "bold",
      interfaceTextSize: "xl",
      editorFamily: "JetBrains Mono",
      editorWeight: "bold",
      editorTextSize: "lg",
    } as const;
    await service.writeConfigPatchTargeted({
      general: { appearance: { fonts: chosen } },
    });
    const written = fs.readFileSync(configPath, "utf8");
    expect(written).toContain("[general.appearance]");
    expect(written).toContain('interface_font = "Fira Sans"');
    expect(written).toContain('interface_font_weight = "bold"');
    expect(written).toContain('interface_text_size = "xl"');
    expect(written).toContain('editor_font = "JetBrains Mono"');
    expect(written).toContain('editor_font_weight = "bold"');
    expect(written).toContain('editor_text_size = "lg"');
    expect((await service.readSettingsProjection()).general.appearance.fonts).toEqual({
      value: chosen,
      source: "config",
    });
    expect(readBootstrapAppearance(configPath).fonts).toEqual(chosen);

    // A family CSS cannot quote safely is never written; the field falls
    // back to its default, which is no key at all.
    await service.writeConfigPatchTargeted({
      general: { appearance: { fonts: { interfaceFamily: 'Evil"; }' } } },
    });
    expect(fs.readFileSync(configPath, "utf8")).not.toContain("interface_font =");

    await service.writeConfigPatchTargeted({
      general: { appearance: { fonts: DESKTOP_APPEARANCE_FONTS_DEFAULT } },
    });
    const restored = fs.readFileSync(configPath, "utf8");
    for (const key of [
      "interface_font",
      "interface_font_weight",
      "interface_text_size",
      "editor_font",
      "editor_font_weight",
      "editor_text_size",
    ]) {
      expect(restored, key).not.toContain(`${key} =`);
    }
    expect((await service.readSettingsProjection()).general.appearance.fonts).toEqual({
      value: DESKTOP_APPEARANCE_FONTS_DEFAULT,
      source: "default",
    });
  });

  it("round-trips every interface text-size notch, writing only a non-default one", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      '[general.appearance]\n# keep me\ntheme = "dark"\n',
    );
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    // Every notch, in an order that also steps back to "md" from each side.
    for (const notch of [...DESKTOP_TEXT_SIZES, "md", "xs", "md"] as const) {
      await service.writeConfigPatchTargeted({
        general: { appearance: { fonts: { interfaceTextSize: notch } } },
      });
      const written = fs.readFileSync(configPath, "utf8");
      if (notch === "md") {
        expect(written, notch).not.toContain("interface_text_size");
      } else {
        expect(written, notch).toContain(`interface_text_size = "${notch}"`);
      }
      // The write touches only its own key.
      expect(written, notch).toContain("# keep me");
      expect(written, notch).toContain('theme = "dark"');

      const expected = { ...DESKTOP_APPEARANCE_FONTS_DEFAULT, interfaceTextSize: notch };
      expect(
        (await service.readSettingsProjection()).general.appearance.fonts?.value,
        notch,
      ).toEqual(expected);
      // The pre-paint bootstrap reads the same value from the same file.
      expect(readBootstrapAppearance(configPath).fonts, notch).toEqual(expected);
    }
  });

  it("reads a hand-edited font key it can use and ignores one it cannot", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[general.appearance]",
        'editor_font = "Iosevka"',
        'editor_font_weight = "heavy"',
        'interface_font = ".SF NS"',
        'interface_text_size = "lg"',
        'editor_text_size = "xxl"',
        "",
      ].join("\n"),
    );
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const expected = {
      ...DESKTOP_APPEARANCE_FONTS_DEFAULT,
      interfaceTextSize: "lg",
      editorFamily: "Iosevka",
    };
    expect((await service.readSettingsProjection()).general.appearance.fonts).toEqual({
      value: expected,
      source: "config",
    });
    expect(readBootstrapAppearance(configPath).fonts).toEqual(expected);
  });

  it("drops the development-only palette key once a color theme is saved", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      '[general.appearance]\n# keep me\ntheme = "dark"\npalette = "catppuccin"\n',
    );
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    // Nothing reads it: the themes stay at their defaults until picked.
    const before = await service.readSettingsProjection();
    expect(before.general.appearance.darkTheme).toEqual({
      value: "tangerine-dark",
      source: "default",
    });

    await service.writeConfigPatchTargeted({
      general: { appearance: { darkTheme: "catppuccin-mocha" } },
    });

    const written = fs.readFileSync(configPath, "utf8");
    expect(written).not.toContain("palette");
    expect(written).toContain('dark_theme = "catppuccin-mocha"');
    expect(written).toContain('theme = "dark"');
    expect(written).toContain("# keep me");
  });

  it("fires onAppearanceChange only when writeConfigPatch touches general.appearance", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const onAppearanceChange = vi.fn();
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      onAppearanceChange,
    });

    // Patches that don't touch appearance must NOT fire the broadcast.
    // The production wiring routes this to all-window IPC fan-out, so
    // every unrelated settings save (update channel, image patches,
    // messaging) would needlessly churn every aux window if we fired
    // on every write.
    await service.writeConfigPatchTargeted({ updates: { channel: "prerelease" } });
    expect(onAppearanceChange).not.toHaveBeenCalled();

    // Patch that explicitly sets non-default appearance values fires
    // with the resolved post-write values.
    await service.writeConfigPatchTargeted({
      general: {
        appearance: {
          theme: "light",
          density: "compact",
        },
      },
    });
    expect(onAppearanceChange).toHaveBeenCalledTimes(1);
    expect(onAppearanceChange).toHaveBeenLastCalledWith({
      theme: "light",
      darkTheme: "tangerine-dark",
      lightTheme: "tangerine-light",
      density: "compact",
      sidebarTextSize: "md",
      transcriptTextSize: "md",
      calmMotion: false,
      fonts: DESKTOP_APPEARANCE_FONTS_DEFAULT,
    });

    // Patch that restores defaults still fires (the renderer needs to
    // know to drop the data-* attributes back to bare-:root values).
    // The byte-preserving patch path deletes the keys from disk; the
    // broadcast payload resolves through the same fallback the read
    // path uses, so subscribers see the defaults.
    await service.writeConfigPatchTargeted({
      general: {
        appearance: {
          theme: "system",
          density: "mission-control",
        },
      },
    });
    expect(onAppearanceChange).toHaveBeenCalledTimes(2);
    expect(onAppearanceChange).toHaveBeenLastCalledWith({
      theme: "system",
      darkTheme: "tangerine-dark",
      lightTheme: "tangerine-light",
      density: "mission-control",
      sidebarTextSize: "md",
      transcriptTextSize: "md",
      calmMotion: false,
      fonts: DESKTOP_APPEARANCE_FONTS_DEFAULT,
    });

    // Patch with `general` but only developerMode (not appearance) must
    // NOT fire — the guard is "did this patch touch the appearance
    // sub-block", not "did it touch the general block".
    await service.writeConfigPatchTargeted({
      general: { developerMode: true },
    });
    expect(onAppearanceChange).toHaveBeenCalledTimes(2);

    // Patch with `general.appearance` but only one field set still fires
    // — the broadcast carries the FULL resolved appearance so subscribers
    // get the complete post-write state.
    await service.writeConfigPatchTargeted({
      general: {
        appearance: { theme: "dark" },
      },
    });
    expect(onAppearanceChange).toHaveBeenCalledTimes(3);
    expect(onAppearanceChange).toHaveBeenLastCalledWith({
      theme: "dark",
      darkTheme: "tangerine-dark",
      lightTheme: "tangerine-light",
      density: "mission-control",
      sidebarTextSize: "md",
      transcriptTextSize: "md",
      calmMotion: false,
      fonts: DESKTOP_APPEARANCE_FONTS_DEFAULT,
    });

    // A theme-only patch is an appearance change too: every window has to
    // recolor.
    await service.writeConfigPatchTargeted({
      general: {
        appearance: { lightTheme: "blue-light" },
      },
    });
    expect(onAppearanceChange).toHaveBeenCalledTimes(4);
    expect(onAppearanceChange).toHaveBeenLastCalledWith({
      theme: "dark",
      darkTheme: "tangerine-dark",
      lightTheme: "blue-light",
      density: "mission-control",
      sidebarTextSize: "md",
      transcriptTextSize: "md",
      calmMotion: false,
      fonts: DESKTOP_APPEARANCE_FONTS_DEFAULT,
    });

    // Calm motion is an appearance axis: every window re-applies
    // `<html data-motion>`.
    await service.writeConfigPatchTargeted({
      general: {
        appearance: { calmMotion: true },
      },
    });
    expect(onAppearanceChange).toHaveBeenCalledTimes(5);
    expect(onAppearanceChange).toHaveBeenLastCalledWith({
      theme: "dark",
      darkTheme: "tangerine-dark",
      lightTheme: "blue-light",
      density: "mission-control",
      sidebarTextSize: "md",
      transcriptTextSize: "md",
      calmMotion: true,
      fonts: DESKTOP_APPEARANCE_FONTS_DEFAULT,
    });

    // Fonts are an appearance axis too, and the payload carries all five
    // font fields resolved, not just the one the patch named.
    await service.writeConfigPatchTargeted({
      general: {
        appearance: { fonts: { editorFamily: "JetBrains Mono" } },
      },
    });
    expect(onAppearanceChange).toHaveBeenCalledTimes(6);
    expect(onAppearanceChange).toHaveBeenLastCalledWith({
      theme: "dark",
      darkTheme: "tangerine-dark",
      lightTheme: "blue-light",
      density: "mission-control",
      sidebarTextSize: "md",
      transcriptTextSize: "md",
      calmMotion: true,
      fonts: {
        ...DESKTOP_APPEARANCE_FONTS_DEFAULT,
        editorFamily: "JetBrains Mono",
      },
    });
  });

  it("notifies onConfigWritten subscribers after every successful write", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const listener = vi.fn();
    const unsubscribe = service.onConfigWritten(listener);

    // Fires for the Git setting the background poller cares about — this is
    // what makes the toggle take effect without a restart.
    await service.writeConfigPatchTargeted({
      git: { backgroundPrPolling: true },
    });
    expect(listener).toHaveBeenCalledTimes(1);
    // The listener runs AFTER the write lands, so a re-read sees the new value.
    expect(
      (await service.readSettingsProjection()).git.backgroundPrPolling.value,
    ).toBe(true);

    // Generic: fires for unrelated writes too (cheap; the poller just re-reads).
    await service.writeConfigPatchTargeted({ updates: { channel: "prerelease" } });
    expect(listener).toHaveBeenCalledTimes(2);

    // Unsubscribe stops delivery.
    unsubscribe();
    await service.writeConfigPatchTargeted({
      git: { backgroundPrPolling: false },
    });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("keeps writes alive when an onConfigWritten listener throws", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    service.onConfigWritten(() => {
      throw new Error("listener boom");
    });

    // A throwing side-effect listener must not fail the settings write.
    await expect(
      service.writeConfigPatchTargeted({ git: { backgroundPrPolling: true } }),
    ).resolves.toBeDefined();
    expect(
      (await service.readSettingsProjection()).git.backgroundPrPolling.value,
    ).toBe(true);
  });

  it("defaults attachment profiles and only persists non-default values", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const initial = await service.readSettingsProjection();
    expect(initial.messaging.attachments.imageProfile).toEqual({
      value: "medium",
      source: "default",
    });
    expect(initial.messaging.attachments.pdfProfile).toEqual({
      value: "high",
      source: "default",
    });

    await service.writeConfigPatchTargeted({
      messaging: {
        attachments: { imageProfile: "actual" },
      },
    });

    const afterActual = fs.readFileSync(configPath, "utf8");
    expect(afterActual).toContain("[messaging.attachments]");
    expect(afterActual).toContain('image_profile = "actual"');
    expect((await service.readSettingsProjection()).messaging.attachments.imageProfile).toEqual({
      value: "actual",
      source: "config",
    });

    await service.writeConfigPatchTargeted({
      messaging: {
        attachments: { imageProfile: "medium" },
      },
    });

    const afterDefault = fs.readFileSync(configPath, "utf8");
    expect(afterDefault).not.toContain("image_profile");
    expect((await service.readSettingsProjection()).messaging.attachments.imageProfile).toEqual({
      value: "medium",
      source: "default",
    });

    await service.writeConfigPatchTargeted({
      messaging: {
        attachments: { pdfProfile: "actual" },
      },
    });

    const afterPdfActual = fs.readFileSync(configPath, "utf8");
    expect(afterPdfActual).toContain('pdf_profile = "actual"');
    expect((await service.readSettingsProjection()).messaging.attachments.pdfProfile).toEqual({
      value: "actual",
      source: "config",
    });

    await service.writeConfigPatchTargeted({
      messaging: {
        attachments: { pdfProfile: "high" },
      },
    });

    const afterPdfDefault = fs.readFileSync(configPath, "utf8");
    expect(afterPdfDefault).not.toContain("pdf_profile");
    expect((await service.readSettingsProjection()).messaging.attachments.pdfProfile).toEqual({
      value: "high",
      source: "default",
    });
  });

  it("defaults the pasted image patch budget and only persists non-default values", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const initial = await service.readSettingsProjection();
    expect(initial.imageUploads.pastedImageMaxPatches).toEqual({
      value: 4096,
      source: "default",
    });

    await service.writeConfigPatchTargeted({
      imageUploads: {
        pastedImageMaxPatches: 0,
      },
    });

    const afterCompact = fs.readFileSync(configPath, "utf8");
    expect(afterCompact).toContain("[image_uploads]");
    expect(afterCompact).toContain("pasted_image_max_patches = 0");
    expect((await service.readSettingsProjection()).imageUploads.pastedImageMaxPatches).toEqual({
      value: 0,
      source: "config",
    });

    await service.writeConfigPatchTargeted({
      imageUploads: {
        pastedImageMaxPatches: 4096,
      },
    });

    const afterDefault = fs.readFileSync(configPath, "utf8");
    expect(afterDefault).not.toContain("pasted_image_max_patches");
    expect((await service.readSettingsProjection()).imageUploads.pastedImageMaxPatches).toEqual({
      value: 4096,
      source: "default",
    });
  });

  it.each([1024, 1536])("uses the safety limit for a legacy %i preset without rewriting config", async (budget) => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const content = `[image_uploads]\n# Keep this comment.\npasted_image_max_patches = ${budget}\n`;
    fs.writeFileSync(configPath, content);
    const service = new DesktopSettingsService({
      configPath, env: {}, secretStore: new MemoryDesktopSecretStore(),
    });
    expect((await service.readSettingsProjection()).imageUploads.pastedImageMaxPatches).toEqual({
      value: 4096, source: "config",
    });
    expect(fs.readFileSync(configPath, "utf8")).toBe(content);
    await service.writeConfigPatchTargeted({ imageUploads: { pastedImageMaxPatches: 4096 } });
    expect(fs.readFileSync(configPath, "utf8")).toContain("# Keep this comment.");
    expect(fs.readFileSync(configPath, "utf8")).not.toContain("pasted_image_max_patches");
  });

  it("marks legacy chat reply composer config when another setting is saved", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[experimental]",
        'chat_reply_composer = "custom-widget-chips"',
        "",
        "[messaging]",
        'tool_update_mode = "show_some"',
      ].join("\n"),
      "utf8",
    );
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    await service.writeConfigPatchTargeted({
      messaging: {
        toolUpdateMode: "show_all",
        managerToolUpdateMode: "show_more",
        showStreamingOption: true,
      },
    });

    const contents = fs.readFileSync(configPath, "utf8");
    expect(contents).toContain(
      "# pwragent-legacy-settings key=chat_reply_composer shape=string-enum used_through=1.0.0-alpha.8 kept_for_older_clients obsolete_no_replacement ignored_by_current_clients remove_when_convenient",
    );
    expect(contents).toContain('chat_reply_composer = "custom-widget-chips"');
    expect(contents).toContain('tool_update_mode = "show_all"');
    expect(contents).toContain('manager_tool_update_mode = "show_more"');
    expect(contents).toContain("show_streaming_option = true");
  });

  it("reads authorized contacts from TOML array-of-tables", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[messaging.telegram]",
        "enabled = true",
        "",
        "[[messaging.telegram.authorized_users]]",
        'id = "111111111"',
        'display_name = "Harold"',
        'full_access_warning = "always"',
        "full_access_warning_dismissed = true",
        "",
        "[[messaging.telegram.authorized_supergroups]]",
        'id = "-1003841603622"',
        'display_name = "PwrAgent ops"',
      ].join("\n"),
      "utf8",
    );

    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const snapshot = await service.readSettingsProjection();

    expect(snapshot.messaging.telegram.authorizedUserIds.value).toEqual([
      {
        id: "111111111",
        displayName: "Harold",
        fullAccessWarningOverride: "always",
        fullAccessWarningDismissed: true,
      },
    ]);
    expect(snapshot.messaging.telegram.authorizedSupergroups.value).toEqual([
      { id: "-1003841603622", displayName: "PwrAgent ops" },
    ]);
  });

  it("round-trips normalized authorized contact usernames", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[[messaging.slack.authorized_users]]",
        'id = "U079K80HTGS"',
        'display_name = "Harold Hunt"',
        'username = "@hhunt"',
      ].join("\n"),
      "utf8",
    );
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const before = await service.readSettingsProjection();
    expect(before.messaging.slack.authorizedUserIds.value).toEqual([{
      id: "U079K80HTGS",
      displayName: "Harold Hunt",
      username: "hhunt",
    }]);

    await service.writeConfigPatchTargeted({
      messaging: {
        slack: {
          authorizedUserIds: before.messaging.slack.authorizedUserIds.value,
        },
      },
    });

    expect(fs.readFileSync(configPath, "utf8")).toContain('username = "hhunt"');
    const after = await service.readSettingsProjection();
    expect(after.messaging.slack.authorizedUserIds.value).toEqual([{
      id: "U079K80HTGS",
      displayName: "Harold Hunt",
      username: "hhunt",
    }]);
  });

  it("sanitizes authorized contact display names read from config", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const unsafeDisplayName = "<script>alert(1)</script>Harold\u202e";
    fs.writeFileSync(
      configPath,
      [
        "[[messaging.telegram.authorized_users]]",
        'id = "111111111"',
        `display_name = "${unsafeDisplayName}"`,
      ].join("\n"),
      "utf8",
    );

    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const snapshot = await service.readSettingsProjection();

    expect(snapshot.messaging.telegram.authorizedUserIds.value).toEqual([
      { id: "111111111", displayName: "Harold" },
    ]);
  });

  /**
   * Slack lists every teammate's PwrAgent as "PwrAgent" after @ unless each is
   * renamed. The OS account name makes the suggestion, and a suggestion is
   * not a choice: only a written `app_name` reports the config source.
   */
  it("suggests a Slack app name from the OS account and records the chosen one", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: { USER: "fixture-user" },
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect((await service.readSettingsProjection()).messaging.slack.appName).toEqual({
      value: "PwrAgent - fixture-user",
      source: "default",
    });
    expect(service.readMessagingSettings().slack.appName).toEqual({
      value: "PwrAgent - fixture-user",
      source: "default",
    });

    await service.writeConfigPatchTargeted({
      messaging: { slack: { appName: "Fixture Agent" } },
    });
    expect(fs.readFileSync(configPath, "utf8")).toContain('app_name = "Fixture Agent"');
    expect((await service.readSettingsProjection()).messaging.slack.appName).toEqual({
      value: "Fixture Agent",
      source: "config",
    });

    // A blank name is no choice.
    await service.writeConfigPatchTargeted({
      messaging: { slack: { appName: "" } },
    });
    expect(service.readMessagingSettings().slack.appName.source).toBe("default");
  });

  it("keeps the suggested Slack app name within Slack's 35 characters", () => {
    expect(suggestedSlackAppName({ USERNAME: "fixture-user" })).toBe(
      "PwrAgent - fixture-user",
    );
    expect(
      suggestedSlackAppName({ USER: "an-exceedingly-long-account-name" }),
    ).toBe("PwrAgent - an-exceedingly-long-acco");
    expect(suggestedSlackAppName({})).toBe("PwrAgent");
  });

  it("defaults Slack Live Working Cards off without persisting the default", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const snapshot = await service.readSettingsProjection();
    expect(snapshot.messaging.slack.liveWorkingCards).toEqual({
      value: false,
      source: "default",
    });

    await service.writeConfigPatchTargeted({
      messaging: { slack: { workspaceUrl: "https://example.slack.com" } },
    });
    expect(fs.readFileSync(configPath, "utf8")).not.toContain(
      "live_working_cards",
    );

    await service.writeConfigPatchTargeted({
      messaging: { slack: { liveWorkingCards: true } },
    });
    expect(fs.readFileSync(configPath, "utf8")).toContain(
      "live_working_cards = true",
    );
  });

  it("migrates legacy authorized user arrays when the list is next saved", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[messaging.telegram]",
        'authorized_user_ids = ["111111111"]',
        "streaming_responses = true",
      ].join("\n"),
      "utf8",
    );
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const before = await service.readSettingsProjection();
    expect(before.messaging.telegram.authorizedUserIds.value).toEqual([
      { id: "111111111", displayName: "" },
    ]);
    expect(fs.readFileSync(configPath, "utf8")).toContain(
      'authorized_user_ids = ["111111111"]',
    );

    await service.writeConfigPatchTargeted({
      messaging: {
        telegram: {
          authorizedUserIds: [{ id: "111111111", displayName: "Harold" }],
        },
      },
    });

    const contents = fs.readFileSync(configPath, "utf8");
    expect(contents).toContain(
      "# pwragent-legacy-settings key=authorized_user_ids shape=string-array used_through=1.0.0-alpha.9 kept_for_older_clients",
    );
    expect(contents).toContain('authorized_user_ids = ["111111111"]');
    expect(contents).toContain("[[messaging.telegram.authorized_users]]");
    expect(contents).not.toContain("[[messaging.telegram.authorized_user_ids_list]]");
    expect(contents).toContain('id = "111111111"');
    expect(contents).toContain('display_name = "Harold"');
    expect(contents).toContain("streaming_responses = true");

    const after = await service.readSettingsProjection();
    expect(after.messaging.telegram.authorizedUserIds.value).toEqual([
      { id: "111111111", displayName: "Harold" },
    ]);
  });

  it("migrates interim authorized user list tables to the canonical name", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[messaging.telegram]",
        "streaming_responses = true",
        "",
        "[[messaging.telegram.authorized_user_ids_list]]",
        'id = "111111111"',
        'display_name = "Harold"',
      ].join("\n"),
      "utf8",
    );
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const before = await service.readSettingsProjection();
    expect(before.messaging.telegram.authorizedUserIds.value).toEqual([
      { id: "111111111", displayName: "Harold" },
    ]);

    await service.writeConfigPatchTargeted({
      messaging: {
        telegram: {
          authorizedUserIds: [{ id: "111111111", displayName: "Harold" }],
        },
      },
    });

    const contents = fs.readFileSync(configPath, "utf8");
    expect(contents).toContain("[[messaging.telegram.authorized_users]]");
    expect(contents).not.toContain(
      "[[messaging.telegram.authorized_user_ids_list]]",
    );
    expect(contents).not.toContain("authorized_user_ids =");
    expect(contents).toContain("streaming_responses = true");
  });

  it("loads the worktree storage location from TOML and exposes the effective path", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      ["[worktrees]", 'storage = "in-repo"'].join("\n"),
      "utf8",
    );

    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const snapshot = await service.readSettingsProjection();

    expect(snapshot.worktrees.storage).toEqual({
      value: "in-repo",
      source: "config",
    });
    expect(snapshot.worktrees.effectivePath).toBe(".worktrees");
    expect(service.resolveWorktreeStorage()).toBe("in-repo");
  });

  it("treats PWRAGENT_WORKTREE_STORAGE as a high-precedence override", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      ["[worktrees]", 'storage = "in-repo"'].join("\n"),
      "utf8",
    );

    const service = new DesktopSettingsService({
      configPath,
      env: { PWRAGENT_WORKTREE_STORAGE: "user-home" },
      secretStore: new MemoryDesktopSecretStore(),
    });

    const snapshot = await service.readSettingsProjection();

    expect(snapshot.worktrees.storage).toMatchObject({
      value: "user-home",
      source: "env",
      overriddenByEnv: true,
    });
    expect(snapshot.worktrees.effectivePath).toMatch(
      /\.pwragent\/worktrees$/,
    );
  });

  it("round-trips the worktree storage setting through write + read", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    await service.writeConfigPatchTargeted({ worktrees: { storage: "in-repo" } });

    const tomlOnDisk = fs.readFileSync(configPath, "utf8");
    expect(tomlOnDisk).toContain("[worktrees]");
    expect(tomlOnDisk).toContain('storage = "in-repo"');

    const snapshot = await service.readSettingsProjection();
    expect(snapshot.worktrees.storage.value).toBe("in-repo");
  });

  it("round-trips the Codex auth profile through write + read", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    await service.writeConfigPatchTargeted({ models: { codex: { profile: "work" } } });

    const tomlOnDisk = fs.readFileSync(configPath, "utf8");
    expect(tomlOnDisk).toContain("[models.codex]");
    expect(tomlOnDisk).toContain('profile = "work"');

    const snapshot = await service.readSettingsProjection();
    expect(snapshot.models.codex.profile).toEqual({
      value: "work",
      source: "config",
    });
  });

  it("round-trips ACP agent CLI path overrides through write + read", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    await service.writeConfigPatchTargeted({
      acpAgents: {
        antigravity: { cliPath: "/custom/agy", enabled: false },
        grok: { cliPath: "/custom/grok" },
        qwen: { cliPath: "/custom/qwen" },
      },
    });

    const tomlOnDisk = fs.readFileSync(configPath, "utf8");
    expect(tomlOnDisk).toContain("[acp_agents.antigravity]");
    expect(tomlOnDisk).toContain('cli_path = "/custom/agy"');
    expect(tomlOnDisk).toContain("[acp_agents.grok]");
    expect(tomlOnDisk).toContain('cli_path = "/custom/grok"');
    expect(tomlOnDisk).toContain("[acp_agents.qwen]");
    expect(tomlOnDisk).toContain('cli_path = "/custom/qwen"');

    const snapshot = await service.readSettingsProjection();
    expect(snapshot.acpAgents.antigravity).toEqual({
      cliPath: { value: "/custom/agy", source: "config" },
      enabled: false,
    });
    expect(snapshot.acpAgents.grok.cliPath).toEqual({
      value: "/custom/grok",
      source: "config",
    });
    expect(snapshot.acpAgents.qwen.cliPath).toEqual({
      value: "/custom/qwen",
      source: "config",
    });
  });

  it("defaults ACP agents to enabled and round-trips a disable through write + read", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    // Unset → enabled by default (on-by-default policy).
    const initial = await service.readSettingsProjection();
    expect(initial.acpAgents.gemini.enabled).toBe(true);
    expect(initial.acpAgents.kimi.enabled).toBe(true);

    await service.writeConfigPatchTargeted({
      acpAgents: { kimi: { enabled: false } },
    });

    const tomlOnDisk = fs.readFileSync(configPath, "utf8");
    expect(tomlOnDisk).toContain("[acp_agents.kimi]");
    expect(tomlOnDisk).toContain("enabled = false");

    const snapshot = await service.readSettingsProjection();
    expect(snapshot.acpAgents.kimi.enabled).toBe(false);
    // Untouched agents stay enabled.
    expect(snapshot.acpAgents.gemini.enabled).toBe(true);
  });

  it("retires legacy Grok fork managed-build keys after the 1.6 series", () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[acp_agents.grok]",
        "enabled = true",
        "managed_builds = false",
        'managed_build_channel = "prerelease"',
        "",
      ].join("\n"),
      "utf8",
    );

    expect(retireLegacyDesktopSettings(configPath, "1.6.9").changed).toBe(false);
    const retired = retireLegacyDesktopSettings(configPath, "1.7.0");
    expect(retired.changed).toBe(true);
    expect(retired.retired).toEqual(expect.arrayContaining([
      "acp_agents.grok.managed_builds",
      "acp_agents.grok.managed_build_channel",
    ]));
    const after = fs.readFileSync(configPath, "utf8");
    expect(after).toContain("enabled = true");
    expect(after).not.toContain("managed_builds");
    expect(after).not.toContain("managed_build_channel");
  });

  it("sets CODEX_HOME for the selected Codex auth profile", () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      ["[models.codex]", 'profile = "work"'].join("\n"),
      "utf8",
    );
    const service = new DesktopSettingsService({
      configPath,
      env: { CODEX_HOME: path.join(root, "codex") } as NodeJS.ProcessEnv,
      secretStore: new MemoryDesktopSecretStore(),
      resolveCodexShellEnv: () => ({}),
    });

    expect(service.resolveCodexSpawnEnv().CODEX_HOME).toBe(
      path.join(root, "codex", "profiles", "work"),
    );
  });

  it("sets the selected Codex auth profile on integrated terminal shells", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const codexRoot = path.join(root, "codex");
    fs.writeFileSync(
      configPath,
      ["[models.codex]", 'profile = "work"'].join("\n"),
      "utf8",
    );
    const service = new DesktopSettingsService({
      configPath,
      env: { CODEX_HOME: codexRoot } as NodeJS.ProcessEnv,
      secretStore: new MemoryDesktopSecretStore(),
      resolveCodexShellEnv: () => ({
        CODEX_HOME: path.join(root, "login-shell-default"),
        PATH: ["/opt/homebrew/bin", "/usr/bin"].join(path.delimiter),
      }),
    });

    const terminalEnv = await service.resolveTerminalSpawnEnvAsync();
    expect(terminalEnv.CODEX_HOME).toBe(path.join(codexRoot, "profiles", "work"));
    expectBundledGitPath(terminalEnv.PATH, ["/opt/homebrew/bin", "/usr/bin"]);
  });

  it("uses only already-active managed runtimes for integrated terminals", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, [
      "[experimental]",
      "token_miser_enabled = true",
      "",
      "[acp_agents.grok]",
      "managed_builds = true",
      "",
    ].join("\n"));
    const ensureManagedCodexRuntime = vi.fn(async () => ({
      appServerCommand: "/pwragent/codex/codex-app-server",
      codeModeHostCommand: "/pwragent/codex/codex-code-mode-host",
      command: "/pwragent/codex/versions/current/codex",
      metadata: {
        asset: "pwragent-codex-0.149.0-pwragent.2-darwin-arm64.tar.gz",
        checkedAt: 1,
        installedAt: 1,
        repository: "pwrdrvr/codex",
        schemaVersion: 1,
        sha256: "a".repeat(64),
        tag: "pwragent-v0.149.0-pwragent.2",
        version: "0.149.0-pwragent.2",
      },
    }));
    const resolveActiveManagedGrokCommand = vi.fn(
      () => "/pwragent/grok/versions/current/grok",
    );
    const service = new DesktopSettingsService({
      codexDiscoveryCoordinator: {
        discover: vi.fn(async (configuredCommand?: string) => ({
          candidates: configuredCommand
            ? [{
                command: configuredCommand,
                executable: true,
                selected: true,
                source: "config" as const,
                version: "0.149.0-pwragent.2",
              }]
            : [],
        })),
        invalidate: vi.fn(),
        resolve: vi.fn(async () => ({
          command: "/usr/local/bin/codex",
          source: "path" as const,
        })),
      },
      configPath,
      ensureManagedCodexRuntime,
      env: {},
      resolveActiveManagedGrokCommand,
      secretStore: new MemoryDesktopSecretStore(),
    });

    await service.refreshStartupDiscovery(
      issueProviderDiscoveryPermit("startup"),
    );
    ensureManagedCodexRuntime.mockClear();

    expect(service.resolveIntegratedTerminalCommands()).toEqual([
      bundledGitExecutable(), bundledGitLfsExecutable(),
      "/pwragent/codex/versions/current/codex",
      "/pwragent/grok/versions/current/grok",
    ]);
    expect(ensureManagedCodexRuntime).not.toHaveBeenCalled();
    expect(resolveActiveManagedGrokCommand).toHaveBeenCalledTimes(1);
  });

  it("falls back to the configured Codex path when Token Miser has no runtime yet", () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[experimental]",
        "token_miser_enabled = true",
        "",
        "[acp_agents.grok]",
        "enabled = false",
        "",
        "[models.codex]",
        'path = "/custom/codex/bin/codex"',
      ].join("\n"),
      "utf8",
    );
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    // Token Miser is on but no managed runtime is active: still installing, or
    // the download failed. Threads fall back to the configured command here,
    // so a terminal that pinned nothing would send `codex` somewhere else.
    expect(service.resolveIntegratedTerminalCommands()).toEqual([
      bundledGitExecutable(), bundledGitLfsExecutable(),
      "/custom/codex/bin/codex",
    ]);
  });

  it("uses configured Codex and Grok overrides without managed runtime work", () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[acp_agents.grok]",
        'cli_path = "/custom/grok/bin/grok"',
        "managed_builds = true",
        "",
        "[models.codex]",
        'path = "/custom/codex/bin/codex"',
      ].join("\n"),
      "utf8",
    );
    const resolveActiveManagedGrokCommand = vi.fn(
      () => "/pwragent/grok/versions/current/grok",
    );
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      resolveActiveManagedGrokCommand,
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect(service.resolveIntegratedTerminalCommands()).toEqual([
      bundledGitExecutable(), bundledGitLfsExecutable(),
      "/custom/codex/bin/codex",
      "/custom/grok/bin/grok",
    ]);
    expect(resolveActiveManagedGrokCommand).not.toHaveBeenCalled();
  });

  it("does not prepend a configured Grok override when Grok is disabled", () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[acp_agents.grok]",
        "enabled = false",
        'cli_path = "/disabled/grok/bin/grok"',
        "managed_builds = true",
        "",
        "[models.codex]",
        'path = "/custom/codex/bin/codex"',
      ].join("\n"),
      "utf8",
    );
    const resolveActiveManagedGrokCommand = vi.fn(
      () => "/pwragent/grok/versions/current/grok",
    );
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      resolveActiveManagedGrokCommand,
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect(service.resolveIntegratedTerminalCommands()).toEqual([
      bundledGitExecutable(), bundledGitLfsExecutable(),
      "/custom/codex/bin/codex",
    ]);
    expect(resolveActiveManagedGrokCommand).not.toHaveBeenCalled();
  });

  it("keeps CODEX_HOME fixed to the startup Codex auth profile", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      ["[models.codex]", 'profile = "work"'].join("\n"),
      "utf8",
    );
    const service = new DesktopSettingsService({
      configPath,
      env: { CODEX_HOME: path.join(root, "codex") } as NodeJS.ProcessEnv,
      secretStore: new MemoryDesktopSecretStore(),
      resolveCodexShellEnv: () => ({}),
    });

    await service.writeConfigPatchTargeted({
      models: { codex: { profile: "personal" } },
    });

    const snapshot = await service.readSettingsProjection();
    expect(snapshot.models.codex.profile.value).toBe("personal");
    expect(service.resolveStartupCodexHome()).toBe(
      path.join(root, "codex", "profiles", "work"),
    );
    expect(service.resolveCodexSpawnEnv().CODEX_HOME).toBe(
      path.join(root, "codex", "profiles", "work"),
    );
  });

  it("never reads the operator's home profile when given a child env", () => {
    // The operator's real ~/.pwragent chose another Git; this process runs
    // under its own PWRAGENT_HOME. An injected env names neither root.
    const home = createTempRoot();
    const operatorProfile = path.join(home, ".pwragent", "profiles", "default");
    fs.mkdirSync(operatorProfile, { recursive: true });
    fs.writeFileSync(
      path.join(operatorProfile, "config.toml"),
      "[applications.git]\npath = \"/operator/host-git/bin/git\"\n",
    );
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("PWRAGENT_HOME", createTempRoot());
    try {
      const service = new DesktopSettingsService({
        env: { PATH: ["/usr/bin", "/bin"].join(path.delimiter) } as NodeJS.ProcessEnv,
        secretStore: new MemoryDesktopSecretStore(),
        resolveCodexShellEnv: () => ({ PATH: "/usr/bin" }),
      });

      expect(service.resolveGitCommandPreference()).toBeUndefined();
      expectBundledGitPath(service.resolveCodexSpawnEnv().PATH, ["/usr/bin"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("adds login shell PATH entries to the Codex app-server spawn env", () => {
    const service = new DesktopSettingsService({
      env: { PATH: ["/usr/bin", "/bin"].join(path.delimiter) } as NodeJS.ProcessEnv,
      secretStore: new MemoryDesktopSecretStore(),
      resolveCodexShellEnv: () => ({
        NVM_DIR: "/Users/alice/.nvm",
        PATH: ["/Users/alice/.sdkman/candidates/sbt/current/bin", "/usr/bin"].join(path.delimiter),
      }),
    });

    expectBundledGitPath(service.resolveCodexSpawnEnv().PATH, [
      "/Users/alice/.sdkman/candidates/sbt/current/bin",
      "/usr/bin",
    ]);
    expect(service.resolveCodexSpawnEnv().NVM_DIR).toBe("/Users/alice/.nvm");
  });

  it("keeps the PwrAgent renderer URL out of Codex and terminal child environments", async () => {
    const service = new DesktopSettingsService({
      env: {
        ELECTRON_RENDERER_URL: "http://localhost:5173",
        PATH: ["/usr/bin", "/bin"].join(path.delimiter),
      } as NodeJS.ProcessEnv,
      secretStore: new MemoryDesktopSecretStore(),
      resolveCodexShellEnv: () => ({
        ELECTRON_RENDERER_URL: "http://localhost:5175",
        PATH: ["/opt/homebrew/bin", "/usr/bin"].join(path.delimiter),
        NVM_DIR: "/Users/alice/.nvm",
      }),
    });

    const codexEnv = service.resolveCodexSpawnEnv();
    const terminalEnv = await service.resolveTerminalSpawnEnvAsync();

    expect(codexEnv).not.toHaveProperty("ELECTRON_RENDERER_URL");
    expect(terminalEnv).not.toHaveProperty("ELECTRON_RENDERER_URL");
    expect(codexEnv.NVM_DIR).toBe("/Users/alice/.nvm");
    expect(terminalEnv.NVM_DIR).toBe("/Users/alice/.nvm");
    expectBundledGitPath(codexEnv.PATH, ["/opt/homebrew/bin", "/usr/bin"]);
    expectBundledGitPath(terminalEnv.PATH, ["/opt/homebrew/bin", "/usr/bin"]);
  });

  it("applies env overrides above TOML", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[experimental]",
        'chat_reply_composer = "textarea"',
        "",
        "[messaging.telegram]",
        "enabled = false",
        'authorized_user_ids = ["111111111"]',
        "",
        "[models.codex]",
        'path = "codex-config"',
      ].join("\n"),
      "utf8",
    );
    const service = new DesktopSettingsService({
      configPath,
      env: {
        PWRAGENT_EXPERIMENTAL_CHAT_REPLY_COMPOSER: "custom-widget-chips",
        PWRAGENT_MESSAGING_INPUT_DEBOUNCE_MS: "250",
        PWRAGENT_MESSAGING_TELEGRAM_ENABLED: "true",
        PWRAGENT_MESSAGING_TELEGRAM_STREAMING_RESPONSES: "true",
        PWRAGENT_MESSAGING_TELEGRAM_AUTHORIZED_USER_IDS: "222222222,333333333",
        PWRAGENT_CODEX_COMMAND: "codex-env",
        PWRAGENT_GH_COMMAND: "/custom/bin/gh",
      },
      secretStore: new MemoryDesktopSecretStore(),
    });

    const snapshot = await service.readSettingsProjection();

    expect(snapshot.experimental.chatReplyComposer).toEqual({
      value: "tiptap-wysiwyg-markdown-chips",
      source: "default",
    });
    expect(snapshot.messaging.telegram.enabled).toMatchObject({
      value: true,
      source: "env",
      overriddenByEnv: true,
    });
    expect(snapshot.messaging.inputDebounceMs).toMatchObject({
      value: 250,
      source: "env",
      overriddenByEnv: false,
    });
    expect(snapshot.messaging.telegram.streamingResponses).toMatchObject({
      value: true,
      source: "env",
      overriddenByEnv: false,
    });
    expect(snapshot.messaging.telegram.authorizedUserIds).toMatchObject({
      value: [
        { id: "222222222", displayName: "" },
        { id: "333333333", displayName: "" },
      ],
      source: "env",
      overriddenByEnv: true,
    });
    expect(snapshot.models.codex.path).toMatchObject({
      value: "codex-env",
      source: "env",
      overriddenByEnv: true,
    });
    expect(snapshot.applications.gh.path).toMatchObject({
      value: "/custom/bin/gh",
      source: "env",
    });
    expect(service.resolveCodexCommandPreference()).toBe("codex-env");
    expect(service.resolveGhCommandPreference()).toBe("/custom/bin/gh");
  });

  it("rereads secret metadata without decrypting stored values", async () => {
    const readTelegramGrants = vi.fn();
    const getSecret = vi.fn(async () => {
      throw new Error("secret values should not be decrypted for settings snapshots");
    });
    const getSecretSync = vi.fn(() => {
      throw new Error("secret values should not be decrypted for settings snapshots");
    });
    const hasSecret = vi.fn(async (name) => name === "telegramBotToken");
    const secretStore: DesktopSecretStore = {
      describe: () => ({
        available: true,
        backend: "safeStorage",
        encrypted: true,
      }),
      hasSecret,
      getSecret,
      getSecretSync,
      setSecret: vi.fn(),
      deleteSecret: vi.fn(),
    };
    const service = new DesktopSettingsService({
      configPath: path.join(createTempRoot(), "config.toml"),
      env: {},
      secretStore,
      telegramPairingStorage: { readTelegramGrants, dismissTelegramGrantWarning: vi.fn() },
    });

    const snapshot = await service.readSettingsProjection();
    const secretMetadataReads = hasSecret.mock.calls.length;
    const repeatedSnapshot = await service.readSettingsProjection();

    expect(snapshot.messaging.telegram.botToken).toMatchObject({
      configured: true,
      source: "keychain",
      writable: true,
    });
    expect(repeatedSnapshot.messaging.telegram.botToken).toEqual(
      snapshot.messaging.telegram.botToken,
    );
    expect(hasSecret).toHaveBeenCalledWith("telegramBotToken");
    expect(hasSecret).toHaveBeenCalledTimes(secretMetadataReads * 2);
    const messaging = await service.readMessagingProjection();
    expect(messaging.messaging.telegram.botToken).toEqual(snapshot.messaging.telegram.botToken);
    expect(getSecret).not.toHaveBeenCalled();
    expect(getSecretSync).not.toHaveBeenCalled();
    expect(readTelegramGrants).not.toHaveBeenCalled();
  });

  it("surfaces secret access errors on settings snapshots", async () => {
    const secretStore: DesktopSecretStore = {
      describe: () => ({
        available: true,
        backend: "safeStorage",
        encrypted: true,
      }),
      getSecretAccessError: vi.fn(
        (name) =>
          name === "telegramBotToken"
            ? "PwrAgent could not unlock secret storage."
            : undefined,
      ),
      hasSecret: vi.fn(async () => false),
      getSecret: vi.fn(),
      getSecretSync: vi.fn(),
      setSecret: vi.fn(),
      deleteSecret: vi.fn(),
    };
    const service = new DesktopSettingsService({
      configPath: path.join(createTempRoot(), "config.toml"),
      env: {},
      secretStore,
    });

    const snapshot = await service.readSettingsProjection();

    expect(snapshot.messaging.telegram.botToken).toMatchObject({
      configured: false,
      source: "unset",
      writable: true,
      unavailableReason: "PwrAgent could not unlock secret storage.",
    });
  });

  it("writes non-secret patches without writing plaintext secrets to TOML", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const secretStore = new MemoryDesktopSecretStore();
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore,
    });

    await service.writeConfigPatchTargeted({
      general: { messagingAcknowledgment },
      messaging: {
        inputDebounceMs: 1250,
        toolUpdateMode: "show_less",
        telegram: {
          enabled: true,
          streamingResponses: true,
          authorizedUserIds: [{ id: "111111111", displayName: "Harold" }],
          authorizedSupergroups: [],
        },
      },
      models: {
        codex: {
          path: "codex",
        },
      },
      applications: {
        terminal: {
          preferredId: "ghostty",
        },
        gh: {
          path: "/opt/homebrew/bin/gh",
        },
      },
    });
    await service.replaceSecret("telegramBotToken", "123456789:secret-token");

    const contents = fs.readFileSync(configPath, "utf8");
    const snapshot = await service.readSettingsProjection();

    expect(contents).toContain("[messaging.telegram]");
    expect(contents).toContain("[messaging]");
    expect(contents).toContain("input_debounce_ms = 1250");
    expect(contents).toContain('tool_update_mode = "show_less"');
    expect(contents).toContain("streaming_responses = true");
    expect(contents).not.toContain("authorized_user_ids =");
    expect(contents).toContain("[[messaging.telegram.authorized_users]]");
    expect(contents).toContain('id = "111111111"');
    expect(contents).toContain('display_name = "Harold"');
    expect(contents).toContain("[applications.terminal]");
    expect(contents).toContain('preferred_id = "ghostty"');
    expect(contents).toContain("[applications.gh]");
    expect(contents).toContain('path = "/opt/homebrew/bin/gh"');
    expect(contents).not.toContain("123456789:secret-token");
    expect(JSON.stringify(snapshot)).not.toContain("123456789:secret-token");
    expect(snapshot.messaging.telegram.botToken).toMatchObject({
      configured: true,
      source: "keychain",
      writable: true,
    });
  });

  it("treats empty comma-separated env lists as empty lists", async () => {
    const service = new DesktopSettingsService({
      configPath: path.join(createTempRoot(), "config.toml"),
      env: {
        PWRAGENT_MESSAGING_DISCORD_AUTHORIZED_GUILDS: " , ",
      },
      secretStore: new MemoryDesktopSecretStore(),
    });

    const snapshot = await service.readSettingsProjection();

    expect(snapshot.messaging.discord.authorizedGuilds).toEqual({
      value: [],
      source: "env",
      overriddenByEnv: false,
    });
  });

  it("reports process-level messaging disable overrides", async () => {
    const service = new DesktopSettingsService({
      argv: ["electron", "--disable-messaging"],
      configPath: path.join(createTempRoot(), "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const snapshot = await service.readSettingsProjection();

    expect(snapshot.runtime.messaging).toEqual({
      disabled: true,
      overrideActive: true,
      disabledReasonKind: "explicit_override",
      disabledReason: "--disable-messaging was provided at startup",
    });
  });

  it("reports malformed TOML without throwing from readSettings", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, "[experimental]\nchat_reply_composer\n", "utf8");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const snapshot = await service.readSettingsProjection();

    expect(snapshot.configError).toContain("Invalid TOML line");
    expect(snapshot.experimental.chatReplyComposer).toEqual({
      value: "tiptap-wysiwyg-markdown-chips",
      source: "default",
    });
  });

  it("refuses to overwrite malformed TOML on save", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      "[experimental]\nchat_reply_composer\n[messaging.telegram]\nenabled = true\n",
      "utf8",
    );
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    await expect(
      service.writeConfigPatchTargeted({
        experimental: {
          fullAccessRiskWarningDismissed: true,
        },
      }),
    ).rejects.toThrow("could not be parsed");
    expect(fs.readFileSync(configPath, "utf8")).toContain("chat_reply_composer");
    expect(fs.readFileSync(configPath, "utf8")).toContain("enabled = true");
  });

  it("round-trips Mattermost settings through TOML and exposes them in the snapshot", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const secretStore = new MemoryDesktopSecretStore();
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore,
      now: () => 1,
    });

    await service.writeConfigPatchTargeted({
      general: { messagingAcknowledgment },
      messaging: {
        mattermost: {
          enabled: true,
          streamingResponses: true,
          serverUrl: "https://chat.example.com",
          callbackBaseUrl: "https://tunnel.example.com/mm",
          slashCommandPrefix: "agent_",
          registerSlashCommands: true,
          authorizedUserIds: [
            { id: "userA", displayName: "Alice" },
            { id: "userB", displayName: "Bob" },
          ],
          authorizedTeams: [
            { id: "teamabcdefghijklmnopqrstu1", displayName: "Dev Team" },
          ],
          authorizedConversations: [
            { id: "channelabcdefghijklmn12345", displayName: "Town Square" },
          ],
        },
      },
    });

    await service.replaceSecret("mattermostBotToken", "token-abc");
    await service.replaceSecret("mattermostHmacSecret", "hmac-secret");

    const contents = fs.readFileSync(configPath, "utf8");
    expect(contents).toContain("[messaging.mattermost]");
    expect(contents).toContain('server_url = "https://chat.example.com"');
    expect(contents).toContain("register_slash_commands = true");
    expect(contents).not.toContain("callback_port");
    expect(contents).toContain('slash_command_prefix = "agent_"');
    expect(contents).not.toContain("authorized_user_ids =");
    expect(contents).toContain("[[messaging.mattermost.authorized_users]]");
    expect(contents).toContain('id = "userA"');
    expect(contents).toContain('display_name = "Alice"');
    expect(contents).toContain("[[messaging.mattermost.authorized_teams]]");
    expect(contents).toContain('id = "teamabcdefghijklmnopqrstu1"');
    expect(contents).toContain("[[messaging.mattermost.authorized_conversations]]");
    expect(contents).toContain('id = "channelabcdefghijklmn12345"');
    // Bot token + HMAC secret never written to TOML
    expect(contents).not.toContain("token-abc");
    expect(contents).not.toContain("hmac-secret");

    const snapshot = await service.readSettingsProjection();
    expect(snapshot.messaging.mattermost.enabled).toMatchObject({
      value: true,
      source: "config",
    });
    expect(snapshot.messaging.mattermost.streamingResponses).toMatchObject({
      value: true,
      source: "config",
    });
    expect(snapshot.messaging.mattermost.serverUrl.value).toBe(
      "https://chat.example.com",
    );
    expect(snapshot.messaging.mattermost.callbackBaseUrl.value).toBe(
      "https://tunnel.example.com/mm",
    );
    expect(snapshot.messaging.mattermost.slashCommandPrefix.value).toBe(
      "agent_",
    );
    expect(snapshot.messaging.mattermost.registerSlashCommands.value).toBe(
      true,
    );
    expect(snapshot.messaging.mattermost.authorizedUserIds.value).toEqual([
      { id: "userA", displayName: "Alice" },
      { id: "userB", displayName: "Bob" },
    ]);
    expect(snapshot.messaging.mattermost.authorizedTeams.value).toEqual([
      { id: "teamabcdefghijklmnopqrstu1", displayName: "Dev Team" },
    ]);
    expect(snapshot.messaging.mattermost.authorizedConversations.value).toEqual([
      { id: "channelabcdefghijklmn12345", displayName: "Town Square" },
    ]);
    expect(snapshot.messaging.mattermost.botToken).toMatchObject({
      configured: true,
      source: "keychain",
      writable: true,
    });
    expect(snapshot.messaging.mattermost.hmacSecret).toMatchObject({
      configured: true,
      source: "keychain",
      writable: true,
    });

    expect(service.resolveMattermostBotTokenSync()).toBe("token-abc");
    expect(service.resolveMattermostHmacSecretSync()).toBe("hmac-secret");
    expect(service.resolveMattermostServerUrlSync()).toBe(
      "https://chat.example.com",
    );
  });

  it("reports unset Mattermost defaults and uses pwragent_ as the slash prefix default", async () => {
    const service = new DesktopSettingsService({
      configPath: path.join(createTempRoot(), "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const snapshot = await service.readSettingsProjection();
    expect(snapshot.messaging.mattermost.enabled).toMatchObject({
      value: false,
      source: "default",
    });
    expect(snapshot.messaging.mattermost.slashCommandPrefix).toMatchObject({
      value: "pwragent_",
      source: "default",
    });
    expect(snapshot.messaging.mattermost.registerSlashCommands).toMatchObject({
      value: false,
      source: "default",
    });
    expect(snapshot.messaging.mattermost.botToken.configured).toBe(false);
    expect(snapshot.messaging.mattermost.hmacSecret.configured).toBe(false);
  });

  it("env Mattermost overrides flag overriddenByEnv on the snapshot", async () => {
    const service = new DesktopSettingsService({
      configPath: path.join(createTempRoot(), "config.toml"),
      env: {
        PWRAGENT_MESSAGING_MATTERMOST_BOT_TOKEN: "env-token",
        PWRAGENT_MESSAGING_MATTERMOST_SERVER_URL: "https://env.example.com",
        PWRAGENT_MESSAGING_MATTERMOST_REGISTER_SLASH_COMMANDS: "true",
      },
      secretStore: new MemoryDesktopSecretStore(),
    });

    const snapshot = await service.readSettingsProjection();
    expect(snapshot.messaging.mattermost.botToken).toMatchObject({
      configured: true,
      source: "env",
      writable: false,
      overriddenByEnv: true,
    });
    expect(snapshot.messaging.mattermost.serverUrl).toMatchObject({
      value: "https://env.example.com",
      source: "env",
    });
    expect(snapshot.messaging.mattermost.registerSlashCommands).toMatchObject({
      value: true,
      source: "env",
    });
    expect(service.resolveMattermostBotTokenSync()).toBe("env-token");
    expect(service.resolveMattermostServerUrlSync()).toBe(
      "https://env.example.com",
    );
  });

  it("defaults Feishu tenant URL from the selected tenant region", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[messaging.feishu]",
        'tenant_region = "lark"',
        'tenant_url = "https://open.larksuite.com"',
        'callback_base_url = "http://127.0.0.1:47823"',
      ].join("\n"),
      "utf8",
    );
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const snapshot = await service.readSettingsProjection();

    expect(snapshot.messaging.feishu.tenantRegion).toEqual({
      value: "lark",
      source: "config",
    });
    expect(snapshot.messaging.feishu.inboundMode).toEqual({
      value: "persistent",
      source: "default",
    });
    expect(snapshot.messaging.feishu.tenantUrl).toEqual({
      value: "",
      source: "default",
    });
    expect(snapshot.messaging.feishu.callbackBaseUrl).toEqual({
      value: "",
      source: "default",
    });
    expect(service.resolveFeishuTenantUrlSync()).toBe("https://open.larksuite.com");
  });

  it("reports unavailable secret storage and blocks secret writes", async () => {
    const service = new DesktopSettingsService({
      configPath: path.join(createTempRoot(), "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore({
        available: false,
        backend: "unavailable",
        encrypted: false,
        unavailableReason: "No secure backend",
      }),
    });
    await service.writeConfigPatchTargeted({ general: { messagingAcknowledgment } });

    const snapshot = await service.readSettingsProjection();

    expect(snapshot.secretStorage.available).toBe(false);
    expect(snapshot.messaging.telegram.botToken).toMatchObject({
      configured: false,
      source: "unset",
      writable: false,
      unavailableReason: "No secure backend",
    });
    await expect(service.replaceSecret("telegramBotToken", "bot-secret")).rejects.toThrow(
      "No secure backend",
    );
  });

  it.each([true, false])("ignores the retired diff condensation toggle and preserves enabled=%s for downgrade", async (enabled) => {
    const configPath = path.join(createTempRoot(), "config.toml");
    const legacy = [
      "[experimental.diff_condensation]",
      "# Operator comment",
      `enabled = ${enabled}`,
      "",
    ].join("\n");
    fs.writeFileSync(configPath, legacy);
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const initial = await service.readSettingsProjection();
    expect(initial.experimental).not.toHaveProperty("diffCondensation");

    await service.writeConfigPatchTargeted({
      experimental: { fullAccessRiskWarningDismissed: true },
    });

    const updated = await service.readSettingsProjection();
    expect(updated.experimental.fullAccessRiskWarningDismissed).toEqual({
      value: true,
      source: "config",
    });
    expect(fs.readFileSync(configPath, "utf8")).toContain(legacy);
  });

  it("defaults Full Access risk warning dismissal to false and persists it", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const initial = await service.readSettingsProjection();
    expect(initial.experimental.fullAccessRiskWarningDismissed).toEqual({
      value: false,
      source: "default",
    });

    await service.writeConfigPatchTargeted({
      experimental: {
        fullAccessRiskWarningDismissed: true,
      },
    });

    const updated = await service.readSettingsProjection();
    expect(updated.experimental.fullAccessRiskWarningDismissed).toEqual({
      value: true,
      source: "config",
    });
    expect(fs.readFileSync(configPath, "utf8")).toContain(
      "full_access_risk_warning_dismissed = true",
    );
  });

  it.each([true, false])("ignores the retired transcript setting (stored value: %s)", async (enabled) => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const retiredLine = `live_transcript_event_filtering = ${enabled}`;
    fs.writeFileSync(configPath, `[experimental]\n${retiredLine}\n`);
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const initial = await service.readSettingsProjection();
    expect(initial.experimental).not.toHaveProperty("liveTranscriptEventFiltering");
    await service.writeConfigPatchTargeted({ experimental: { fullAccessRiskWarningDismissed: true } });
    const updated = await service.readSettingsProjection();
    expect(updated.experimental).not.toHaveProperty("liveTranscriptEventFiltering");
    expect(updated.experimental.fullAccessRiskWarningDismissed).toEqual({
      value: true,
      source: "config",
    });
    // An unrelated save preserves the old value for older builds.
    expect(fs.readFileSync(configPath, "utf8")).toContain(retiredLine);
  });

  it("defaults Markdown rendering on and writes only [general.markdown] to a new config", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    expect((await service.readSettingsProjection()).general.markdown).toEqual({
      incrementalRendering: { value: true, source: "default" },
      mathRendering: { value: true, source: "default" },
    });

    await service.writeConfigPatchTargeted({
      general: { markdown: { incrementalRendering: false, mathRendering: false } },
    });

    const reloaded = new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    expect((await reloaded.readSettingsProjection()).general.markdown).toEqual({
      incrementalRendering: { value: false, source: "config" },
      mathRendering: { value: false, source: "config" },
    });
    const text = fs.readFileSync(configPath, "utf8");
    expect(text).toContain("[general.markdown]");
    expect(text).toContain("incremental_rendering = false");
    expect(text).toContain("math_rendering = false");
    expect(text).not.toContain("[experimental]");
    expect(text).not.toContain("pwragent-legacy-settings");
  });

  it("reads Markdown rendering from [experimental] until [general.markdown] holds a value", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, [
      "[general.markdown]",
      'math_rendering = "yes"',
      "",
      "[experimental]",
      "incremental_markdown_rendering = false",
      "markdown_math_rendering = false",
      "",
    ].join("\n"));
    const service = new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    // A wrong-shaped current key falls back to the legacy one.
    expect((await service.readSettingsProjection()).general.markdown).toEqual({
      incrementalRendering: { value: false, source: "config" },
      mathRendering: { value: false, source: "config" },
    });

    fs.writeFileSync(configPath, [
      "[general.markdown]",
      "incremental_rendering = true",
      "",
      "[experimental]",
      "incremental_markdown_rendering = false",
      "",
    ].join("\n"));
    const current = new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    expect((await current.readSettingsProjection()).general.markdown?.incrementalRendering)
      .toEqual({ value: true, source: "config" });
  });

  it("keeps a legacy [experimental] Markdown key updated, marked once, for older builds", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, [
      "# Keep this comment",
      "[experimental]",
      "incremental_markdown_rendering = false",
      "live_transcript_event_filtering = true",
      "",
    ].join("\n"));
    const service = new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });

    for (const enabled of [true, false, true]) {
      await service.writeConfigPatchTargeted({ general: { markdown: { incrementalRendering: enabled } } });
      const text = fs.readFileSync(configPath, "utf8");
      expect(text).toContain(`incremental_markdown_rendering = ${enabled}`);
      expect(text).toContain(`incremental_rendering = ${enabled}`);
    }
    const text = fs.readFileSync(configPath, "utf8");
    expect(text.match(/pwragent-legacy-settings key=incremental_markdown_rendering /g)).toHaveLength(1);
    expect(text).toContain("used_through=1.4.10");
    // The math key was never set here, so saving incremental does not add it.
    expect(text).not.toContain("markdown_math_rendering");
    expect(text).toContain("# Keep this comment");
    expect(text).toContain("live_transcript_event_filtering = true");
  });

  it("defaults Git background PR polling to on and persists an explicit opt-out", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    // With the flag absent, background polling is enabled by default.
    const initial = await service.readSettingsProjection();
    expect(initial.git.backgroundPrPolling).toEqual({
      value: true,
      source: "default",
    });

    await service.writeConfigPatchTargeted({
      git: {
        backgroundPrPolling: false,
      },
    });

    const updated = await service.readSettingsProjection();
    expect(updated.git.backgroundPrPolling).toEqual({
      value: false,
      source: "config",
    });
    const contents = fs.readFileSync(configPath, "utf8");
    expect(contents).toContain("[git]\nbackground_pr_polling = false");
    expect(contents).not.toContain("[experimental]");
  });

  it("defaults GitHub PR automation to on and persists its global choices", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const initial = await service.readSettingsProjection();
    expect(initial.git.prAutoDispatchAllowed).toEqual({
      value: true,
      source: "default",
    });
    expect(initial.git.defaultPrAutoDispatchEnabled).toEqual({
      value: true,
      source: "default",
    });
    expect(initial.git.prAutoDispatchBudgetCapacity).toEqual({
      value: 30,
      source: "default",
    });
    expect(initial.git.prAutoDispatchBudgetRefillPerMinute).toEqual({
      value: 1,
      source: "default",
    });
    expect(initial.git.pausePrAutoDispatchWhenBudgetEmpty).toEqual({
      value: true,
      source: "default",
    });
    expect(service.resolveDefaultPrAutoDispatchEnabled()).toBe(true);

    await service.writeConfigPatchTargeted({
      git: {
        prAutoDispatchAllowed: false,
        defaultPrAutoDispatchEnabled: false,
        prAutoDispatchBudgetCapacity: 42,
        prAutoDispatchBudgetRefillPerMinute: 3,
        pausePrAutoDispatchWhenBudgetEmpty: false,
      },
    });

    const updated = await service.readSettingsProjection();
    expect(updated.git.prAutoDispatchAllowed).toEqual({
      value: false,
      source: "config",
    });
    expect(updated.git.defaultPrAutoDispatchEnabled).toEqual({
      value: false,
      source: "config",
    });
    expect(updated.git.prAutoDispatchBudgetCapacity).toEqual({
      value: 42,
      source: "config",
    });
    expect(updated.git.prAutoDispatchBudgetRefillPerMinute).toEqual({
      value: 3,
      source: "config",
    });
    expect(updated.git.pausePrAutoDispatchWhenBudgetEmpty).toEqual({
      value: false,
      source: "config",
    });
    expect(service.resolveDefaultPrAutoDispatchEnabled()).toBe(false);
    const contents = fs.readFileSync(configPath, "utf8");
    expect(contents).toContain("pr_auto_dispatch_allowed = false");
    expect(contents).toContain("default_pr_auto_dispatch_enabled = false");
    expect(contents).toContain("pr_auto_dispatch_budget_capacity = 42");
    expect(contents).toContain("pr_auto_dispatch_budget_refill_per_minute = 3");
    expect(contents).toContain("pause_pr_auto_dispatch_when_budget_empty = false");
  });

  it("reads the canonical Git background PR polling key", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[git]",
        "background_pr_polling = false",
      ].join("\n"),
      "utf8",
    );
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect((await service.readSettingsProjection()).git.backgroundPrPolling).toEqual({
      value: false,
      source: "config",
    });
  });

  it("reads the legacy experimental background PR polling key when Git is absent", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[experimental]",
        "background_pr_polling = false",
      ].join("\n"),
      "utf8",
    );
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect((await service.readSettingsProjection()).git.backgroundPrPolling).toEqual({
      value: false,
      source: "config",
    });
  });

  it("falls back to the legacy polling key when the canonical Git value is malformed", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[git]",
        'background_pr_polling = "not-a-boolean"',
        "",
        "[experimental]",
        "background_pr_polling = false",
      ].join("\n"),
      "utf8",
    );
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    expect((await service.readSettingsProjection()).git.backgroundPrPolling).toEqual({
      value: false,
      source: "config",
    });
  });

  it("migrates legacy background PR polling lazily without losing config context", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[experimental]",
        "# Keep the older opt-out for downgrade clients.",
        "background_pr_polling = false",
        "",
        "[general]",
        "# Keep this unrelated comment too.",
        "developer_mode = true",
      ].join("\n"),
      "utf8",
    );
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    await service.writeConfigPatchTargeted({
      git: { backgroundPrPolling: true },
    });

    let contents = fs.readFileSync(configPath, "utf8");
    expect(contents).toContain(
      [
        "# Keep the older opt-out for downgrade clients.",
        "# pwragent-legacy-settings key=background_pr_polling shape=boolean used_through=1.0.0-beta.50 kept_for_older_clients",
        "background_pr_polling = true",
      ].join("\n"),
    );
    expect(contents).toContain("[git]\nbackground_pr_polling = true");
    expect(contents).toContain("# Keep this unrelated comment too.");
    expect(contents).toContain("developer_mode = true");
    expect(
      contents.match(/pwragent-legacy-settings key=background_pr_polling/g),
    ).toHaveLength(1);

    await service.writeConfigPatchTargeted({
      git: { backgroundPrPolling: false },
    });

    contents = fs.readFileSync(configPath, "utf8");
    expect(contents).toContain("[git]\nbackground_pr_polling = false");
    expect(
      contents.match(/pwragent-legacy-settings key=background_pr_polling/g),
    ).toHaveLength(1);
  });

  it("defaults thread pricing summary to true and persists it", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const initial = await service.readSettingsProjection();
    expect(initial.experimental.threadPricingSummary).toEqual({
      value: true,
      source: "default",
    });
    expect(initial.experimental.threadPricingDisplayUsd).toEqual({
      value: true,
      source: "default",
    });
    expect(initial.experimental.threadPricingDisplayCodexCredits).toEqual({
      value: false,
      source: "default",
    });

    await service.writeConfigPatchTargeted({
      experimental: {
        threadPricingSummary: false,
        threadPricingDisplayUsd: false,
        threadPricingDisplayCodexCredits: true,
      },
    });

    const updated = await service.readSettingsProjection();
    expect(updated.experimental.threadPricingSummary).toEqual({
      value: false,
      source: "config",
    });
    expect(updated.experimental.threadPricingDisplayUsd).toEqual({
      value: false,
      source: "config",
    });
    expect(updated.experimental.threadPricingDisplayCodexCredits).toEqual({
      value: true,
      source: "config",
    });
    expect(fs.readFileSync(configPath, "utf8")).toContain(
      "thread_pricing_summary = false",
    );
    expect(fs.readFileSync(configPath, "utf8")).toContain(
      "thread_pricing_display_usd = false",
    );
    expect(fs.readFileSync(configPath, "utf8")).toContain(
      "thread_pricing_display_codex_credits = true",
    );
  });

  it("persists exact Codex config warning dismissals across service restarts", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, "# Keep this comment\n[experimental]\nmarkdown_math_rendering = true\n");
    const options = { configPath, env: {}, secretStore: new MemoryDesktopSecretStore() };
    const service = new DesktopSettingsService(options);
    expect((await service.readSettingsProjection()).experimental.codexConfigWarningsDismissed).toEqual({
      value: [],
      source: "default",
    });
    const id = JSON.stringify(["Ignoring unknown `features` requirement `example_feature`", "", "", "", ""]);
    await service.writeConfigPatchTargeted({
      experimental: { codexConfigWarningsDismissed: [id, id] },
    });
    const restarted = new DesktopSettingsService(options);
    expect((await restarted.readSettingsProjection()).experimental.codexConfigWarningsDismissed).toEqual({
      value: [id],
      source: "config",
    });
    const contents = fs.readFileSync(configPath, "utf8");
    expect(contents).toContain("# Keep this comment");
    expect(contents).toContain("markdown_math_rendering = true");
    expect(contents).toContain("codex_config_warnings_dismissed = ");
  });

  it("keeps both Codex warning dismissals when their writes overlap", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    const options = { configPath, env: {}, secretStore: new MemoryDesktopSecretStore() };
    const service = new DesktopSettingsService(options);
    const original = JSON.stringify(["An earlier warning", "", "", "", ""]);
    const first = JSON.stringify(["First warning", "", "", "", ""]);
    const second = JSON.stringify(["Second warning", "", "", "", ""]);
    await service.writeConfigPatchTargeted({ experimental: { codexConfigWarningsDismissed: [original] } });
    await Promise.all([first, second].map((id) => service.writeConfigPatchTargeted({
      experimental: { addCodexConfigWarningDismissal: id },
    })));

    const restarted = new DesktopSettingsService(options);
    expect((await restarted.readSettingsProjection()).experimental.codexConfigWarningsDismissed?.value)
      .toEqual([original, first, second]);
  });

  it("defaults Codex default-mode request_user_input to false and persists it", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const initial = await service.readSettingsProjection();
    expect(initial.experimental.codexDefaultModeRequestUserInput).toEqual({
      value: false,
      source: "default",
    });
    expect(service.resolveCodexDefaultModeRequestUserInput()).toBe(false);
    expect(initial.experimental.codexSkillQuestionsWarningDismissed).toEqual({
      value: false,
      source: "default",
    });

    await service.writeConfigPatchTargeted({
      experimental: {
        codexDefaultModeRequestUserInput: true,
        codexSkillQuestionsWarningDismissed: true,
      },
    });

    const updated = await service.readSettingsProjection();
    expect(updated.experimental.codexDefaultModeRequestUserInput).toEqual({
      value: true,
      source: "config",
    });
    expect(service.resolveCodexDefaultModeRequestUserInput()).toBe(true);
    expect(updated.experimental.codexSkillQuestionsWarningDismissed).toEqual({
      value: true,
      source: "config",
    });
    expect(fs.readFileSync(configPath, "utf8")).toContain(
      "codex_default_mode_request_user_input = true",
    );
    expect(fs.readFileSync(configPath, "utf8")).toContain(
      "codex_skill_questions_warning_dismissed = true",
    );
  });

  it.each([false, true])("ignores legacy Codex discovery %s and preserves it for downgrade", async (discovery) => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const original = `[experimental]\n# keep this comment\ncodex_tool_discovery = ${discovery}\nmanaged_review = true\n`;
    fs.writeFileSync(configPath, original);
    const service = new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    expect((await service.readSettingsProjection()).experimental).not.toHaveProperty("codexToolDiscovery");
    expect(fs.readFileSync(configPath, "utf8")).toBe(original);
    await service.writeConfigPatchTargeted({ experimental: { researchEnabled: true } });
    const saved = fs.readFileSync(configPath, "utf8");
    expect(saved).toContain(`codex_tool_discovery = ${discovery}`);
    expect(saved.match(/pwragent-legacy-settings key=codex_tool_discovery/g)).toHaveLength(1);
    await service.writeConfigPatchTargeted({ experimental: { researchEnabled: false } });
    expect(fs.readFileSync(configPath, "utf8").match(/pwragent-legacy-settings key=codex_tool_discovery/g)).toHaveLength(1);
    expect(saved).toContain("# keep this comment");
    expect(saved).toContain("managed_review = true");
    expect(retireLegacyDesktopSettings(configPath, "1.6.9").retired).toEqual([]);
    expect(retireLegacyDesktopSettings(configPath, "1.7.0-alpha.1").retired).toEqual(["experimental.codex_tool_discovery"]);
    expect(fs.readFileSync(configPath, "utf8")).not.toContain("codex_tool_discovery");
    expect(fs.readFileSync(configPath, "utf8")).toContain("managed_review = true");
    expect(fs.readFileSync(configPath, "utf8")).toContain("# keep this comment");
    expect(fs.readFileSync(configPath, "utf8")).toContain("research_enabled = false");
  });

  it("research is an additive default-off experiment with a targeted config round trip", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, "# keep this comment\n[experimental]\nmanaged_review = true\n");
    const service = new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    expect((await service.readSettingsProjection()).experimental.researchEnabled).toEqual({ value: false, source: "default" });
    for (const enabled of [true, false, true]) {
      await service.writeConfigPatchTargeted({ experimental: { researchEnabled: enabled } });
      const reopened = new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
      expect((await reopened.readSettingsProjection()).experimental.researchEnabled).toEqual({ value: enabled, source: "config" });
      expect(fs.readFileSync(configPath, "utf8")).toContain(`research_enabled = ${enabled}`);
      expect(fs.readFileSync(configPath, "utf8")).toContain("# keep this comment");
      expect(fs.readFileSync(configPath, "utf8")).toContain("managed_review = true");
    }
  });

  it("resolves Research independently of the retired discovery value", async () => {
    for (const research of [undefined, false, true]) {
      for (const discovery of [undefined, false, true]) {
        const root = createTempRoot();
        const configPath = path.join(root, "config.toml");
        const lines = [
          ...(research === undefined ? [] : [`research_enabled = ${research}`]),
          ...(discovery === undefined ? [] : [`codex_tool_discovery = ${discovery}`]),
        ];
        fs.writeFileSync(configPath, `[experimental]\n${lines.join("\n")}\n`);
        const service = new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
        expect(service.resolveResearchEnabled()).toBe(research === true);
      }
    }
  });

  it("persists file outlines independently of Token Miser", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, "[experimental]\ntoken_miser_enabled = true\n");
    const open = () => new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    const service = open();
    expect((await service.readSettingsProjection()).experimental.fileOutlineEnabled).toEqual({ value: false, source: "default" });
    for (const enabled of [true, false]) {
      await service.writeConfigPatchTargeted({ experimental: { fileOutlineEnabled: enabled } });
      const reopened = open();
      expect(reopened.readExperimentalConfig().fileOutlineEnabled).toBe(enabled);
      const { experimental } = await reopened.readSettingsProjection();
      expect(experimental.fileOutlineEnabled).toEqual({ value: enabled, source: "config" });
      expect(experimental.tokenMiserEnabled.value).toBe(true);
    }
  });

  it("persists native IPC and reports the pinned owner value until a restart", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, "[experimental]\ncodex_agent_tools_mcp = false\n");
    const open = () => new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    const supported = process.platform === "darwin" || process.platform === "linux";
    // Each opened service stands for one owner lifetime.
    let owner = open();
    expect((await owner.readSettingsProjection()).experimental.codexAgentToolsNativeIpc)
      .toEqual({ value: false, source: "default", supported });
    expect(owner.pinCodexAgentToolsNativeIpc()).toBe(false);
    for (const enabled of [true, false, true]) {
      await owner.writeConfigPatchTargeted({ experimental: { codexAgentToolsNativeIpc: enabled } });
      expect(fs.readFileSync(configPath, "utf8")).toContain(`codex_agent_tools_native_ipc = ${enabled}`);
      // The running owner keeps its startup value; new-thread MCP stays independent.
      const before = await owner.readSettingsProjection();
      expect(before.experimental.codexAgentToolsNativeIpc)
        .toEqual({ value: enabled, source: "config", supported, active: !enabled });
      expect(before.experimental.codexAgentToolsMcp).toEqual({ value: false, source: "config" });
      expect(owner.pinCodexAgentToolsNativeIpc()).toBe(!enabled);

      owner = open();
      expect(owner.readExperimentalConfig().codexAgentToolsNativeIpc).toBe(enabled);
      expect(owner.pinCodexAgentToolsNativeIpc()).toBe(enabled);
      expect((await owner.readSettingsProjection()).experimental.codexAgentToolsNativeIpc)
        .toEqual({ value: enabled, source: "config", supported, active: enabled });
    }
  });

  it.each([
    { canonical: undefined, legacy: undefined, value: true, source: "default" },
    { canonical: undefined, legacy: false, value: false, source: "config" },
    { canonical: undefined, legacy: true, value: true, source: "config" },
    { canonical: "invalid", legacy: false, value: false, source: "config" },
    { canonical: "invalid", legacy: "invalid", value: true, source: "default" },
    { canonical: true, legacy: false, value: true, source: "config" },
    { canonical: false, legacy: true, value: false, source: "config" },
  ])("resolves and retains checkout preference with canonical=$canonical and legacy=$legacy", async ({ canonical, legacy, value, source }) => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const config = [
      "# existing profile",
      ...(legacy === undefined ? [] : ["[experimental]", `resource_checkouts_enabled = ${JSON.stringify(legacy)}`]),
      ...(canonical === undefined ? [] : ["[federation]", `resource_checkouts_enabled = ${JSON.stringify(canonical)}`]),
      "",
    ].join("\n");
    fs.writeFileSync(configPath, config);
    const open = () => new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    const check = async () => {
      const service = open();
      expect(service.resolveResourceCheckoutsEnabled()).toBe(value);
      expect((await service.readSettingsProjection()).federation.resourceCheckoutsEnabled).toEqual({ value, source });
    };
    await check();
    expect(fs.readFileSync(configPath, "utf8")).toBe(config);
    expect(retireLegacyDesktopSettings(configPath, "1.7.9").changed).toBe(false);
    expect(retireLegacyDesktopSettings(configPath, "1.8.0").retired).toEqual(
      legacy === undefined ? [] : ["experimental.resource_checkouts_enabled"],
    );
    const retiredConfig = fs.readFileSync(configPath, "utf8");
    expect(retiredConfig).toContain("# existing profile");
    expect(retiredConfig).not.toMatch(/\[experimental\]\nresource_checkouts_enabled/);
    await check();
  });

  it("defaults both phone placement reports off and changes each without creating a Factory plan", async () => {
    const configPath = path.join(createTempRoot(), "config.toml");
    const open = () => new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    const service = open();
    expect((await service.readSettingsProjection()).federation).toMatchObject({
      sharePhoneCapacity: { value: false, source: "default" },
      sharePhoneConnection: { value: false, source: "default" },
    });
    for (const [key, value, capacity, network] of [
      ["sharePhoneCapacity", true, true, false],
      ["sharePhoneConnection", true, true, true],
      ["sharePhoneCapacity", false, false, true],
      ["sharePhoneConnection", false, false, false],
    ] as const) {
      await service.writeConfigPatchTargeted({ federation: { [key]: value } });
      const reopened = open();
      expect(reopened.readSavedFactoryAvailability()).toBeUndefined();
      for (const profile of [service, reopened]) {
        const current = profile.readFederationConfig();
        expect(current.sharePhoneCapacity === true).toBe(capacity);
        expect(current.sharePhoneConnection === true).toBe(network);
      }
    }
  });

  it("persists the Federation resource checkout preference", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, "# keep this comment\n[experimental]\nmanaged_review = true\n");
    const open = () => new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    const service = open();
    for (const enabled of [false, true, false]) {
      await service.writeConfigPatchTargeted({ federation: { resourceCheckoutsEnabled: enabled } });
      expect(service.resolveResourceCheckoutsEnabled()).toBe(enabled);
      const reopened = open();
      expect((await reopened.readSettingsProjection()).federation.resourceCheckoutsEnabled).toEqual({
        value: enabled,
        source: "config",
      });
      expect(reopened.resolveResourceCheckoutsEnabled()).toBe(enabled);
      expect(fs.readFileSync(configPath, "utf8")).toBe(
        `# keep this comment\n[experimental]\nmanaged_review = true\n\n[federation]\nresource_checkouts_enabled = ${enabled}\n`,
      );
    }
  });

  it("updates an existing experimental key for downgrades when the Federation setting is saved", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, [
      "[experimental]",
      "# keep this operator comment",
      "resource_checkouts_enabled = false",
      "[federation]",
      'resource_checkouts_enabled = "invalid"',
      "",
    ].join("\n"));
    const service = new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    expect(service.resolveResourceCheckoutsEnabled()).toBe(false);
    for (const enabled of [false, true]) {
      await service.writeConfigPatchTargeted({ federation: { resourceCheckoutsEnabled: enabled } });
      const text = fs.readFileSync(configPath, "utf8");
      expect(text).toContain(`\nresource_checkouts_enabled = ${enabled}\n[federation]\nresource_checkouts_enabled = ${enabled}\n`);
      expect(text).toContain("# keep this operator comment");
      expect(text.match(/pwragent-legacy-settings key=resource_checkouts_enabled /g)).toHaveLength(1);
    }
    expect(retireLegacyDesktopSettings(configPath, "1.8.0").retired).toEqual(["experimental.resource_checkouts_enabled"]);
    expect(fs.readFileSync(configPath, "utf8")).toBe(
      "[experimental]\n# keep this operator comment\n[federation]\nresource_checkouts_enabled = true\n",
    );
  });

  it("defaults managed review to false and persists the additive flag", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, [
      "# keep this operator comment",
      "[experimental]",
      "thread_tool_accounting = true",
      "",
    ].join("\n"));
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    const initial = await service.readSettingsProjection();
    expect(initial.experimental).not.toHaveProperty("threadToolAccounting");
    expect(initial.experimental.managedReview).toEqual({
      value: false,
      source: "default",
    });
    expect(service.resolveManagedReviewEnabled()).toBe(false);

    await service.writeConfigPatchTargeted({
      experimental: { managedReview: true },
    });

    expect((await service.readSettingsProjection()).experimental.managedReview).toEqual({
      value: true,
      source: "config",
    });
    expect(service.resolveManagedReviewEnabled()).toBe(true);
    const written = fs.readFileSync(configPath, "utf8");
    expect(written).toContain("# keep this operator comment");
    expect(written).toContain("thread_tool_accounting = true");
    expect(written).toContain("managed_review = true");
  });

  it("preserves unknown sections written by other builds when saving a patch", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const original = [
      "# config edited by hand — comments must survive",
      "[messaging.telegram]",
      "enabled = true",
      "",
      "# Mattermost block written by a future build the current code doesn't know about",
      "[messaging.mattermost]",
      'server_url = "https://chat.example.com"',
      'callback_base_url = "https://callbacks.example.com"',
      'authorized_user_ids = ["abc-123", "def-456"]',
      "",
      "[unknown.future.section]",
      'opaque_field = "preserve me"',
      "",
    ].join("\n");
    fs.writeFileSync(configPath, original, "utf8");

    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 0,
    });

    await service.writeConfigPatchTargeted({
      messaging: {
        telegram: { enabled: false },
      },
    });

    const after = fs.readFileSync(configPath, "utf8");
    expect(after).toContain("# config edited by hand — comments must survive");
    expect(after).toContain("[messaging.mattermost]");
    expect(after).toContain('server_url = "https://chat.example.com"');
    expect(after).toContain('callback_base_url = "https://callbacks.example.com"');
    expect(after).toContain('authorized_user_ids = ["abc-123", "def-456"]');
    expect(after).toContain("[unknown.future.section]");
    expect(after).toContain('opaque_field = "preserve me"');
    expect(after).toContain("enabled = false");
  });

  it("reads a config that contains inline-table-array values in unknown sections without erroring", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[messaging.telegram]",
        "enabled = true",
        "",
        "# Future schema (unknown to current code) — must parse, not throw.",
        "[messaging.mattermost]",
        'server_url = "https://chat.example.com"',
        "authorized_users = [",
        '  { id = "-1001234567890", label = "Mom\'s group" },',
        '  { id = "-1009876543210", label = "Work team" },',
        "]",
        "",
      ].join("\n"),
      "utf8",
    );

    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 0,
    });

    const snapshot = await service.readSettingsProjection();
    expect(snapshot.configError).toBeUndefined();
    expect(snapshot.messaging.telegram.enabled.value).toBe(true);
  });

  // Gate for the deferred Codex `listThreads` probe. The reader rule is
  // "missing [onboarding] table = migrated", so pre-existing v1.x users
  // upgrade with no regression while brand-new profiles carry an explicit
  // `completed = false` marker that the wizard later flips to true.
  describe("onboarding gate", () => {
    it("treats a missing [onboarding] section as a migrated profile", async () => {
      const root = createTempRoot();
      const configPath = path.join(root, "config.toml");
      fs.writeFileSync(
        configPath,
        ["[general]", "developer_mode = true", ""].join("\n"),
        "utf8",
      );

      const service = new DesktopSettingsService({
        configPath,
        env: {},
        secretStore: new MemoryDesktopSecretStore(),
      });

      const snapshot = await service.readSettingsProjection();
      expect(snapshot.onboarding.completed).toEqual({
        value: true,
        source: "default",
      });
      expect(snapshot.onboarding.completedSource).toEqual({
        value: "migrated",
        source: "default",
      });
      expect(service.resolveOnboardingCompleted()).toBe(true);
    });

    it("treats an empty config as a brand-new profile awaiting the wizard", async () => {
      const root = createTempRoot();
      const configPath = path.join(root, "config.toml");
      // A real fresh profile gets `[onboarding] completed = false`
      // written by `ensureNamedProfileExists`; an absent file follows the
      // same migrated-default path because there is nothing to read.
      // Profile-create-side coverage lives in profile.test.ts.

      const service = new DesktopSettingsService({
        configPath,
        env: {},
        secretStore: new MemoryDesktopSecretStore(),
      });

      const snapshot = await service.readSettingsProjection();
      expect(snapshot.onboarding.completed.value).toBe(true);
      expect(snapshot.onboarding.completedSource.value).toBe("migrated");
    });

    it("honors an explicit completed = false marker as gate-on", async () => {
      const root = createTempRoot();
      const configPath = path.join(root, "config.toml");
      fs.writeFileSync(
        configPath,
        ["[onboarding]", "completed = false", ""].join("\n"),
        "utf8",
      );

      const service = new DesktopSettingsService({
        configPath,
        env: {},
        secretStore: new MemoryDesktopSecretStore(),
      });

      const snapshot = await service.readSettingsProjection();
      expect(snapshot.onboarding.completed).toEqual({
        value: false,
        source: "config",
      });
      expect(snapshot.onboarding.completedSource).toEqual({
        value: "",
        source: "default",
      });
      expect(service.resolveOnboardingCompleted()).toBe(false);
    });

    // The wizard PR (#491) flipped `ONBOARDING_CODEX_GATE_ENABLED` to
    // true now that the wizard UI exists to drive past the gate. This
    // test pins the active behavior: persisted `completed = false`
    // defers the Codex listThreads probe until the wizard calls
    // `completeOnboardingCodexBootstrap`. Pre-existing profiles (no
    // `[onboarding]` table) read as `completedSource = "migrated"` —
    // covered by a separate test below.
    it("isCodexBootstrapDeferred returns true when completed = false (gate active)", async () => {
      const root = createTempRoot();
      const configPath = path.join(root, "config.toml");
      fs.writeFileSync(
        configPath,
        ["[onboarding]", "completed = false", ""].join("\n"),
        "utf8",
      );

      const service = new DesktopSettingsService({
        configPath,
        env: {},
        secretStore: new MemoryDesktopSecretStore(),
      });

      expect(service.resolveOnboardingCompleted()).toBe(false);
      expect(service.isCodexBootstrapDeferred()).toBe(true);
    });

    it("round-trips a wizard completion through writeConfigPatch", async () => {
      const root = createTempRoot();
      const configPath = path.join(root, "config.toml");
      fs.writeFileSync(
        configPath,
        ["[onboarding]", "completed = false", ""].join("\n"),
        "utf8",
      );

      const service = new DesktopSettingsService({
        configPath,
        env: {},
        secretStore: new MemoryDesktopSecretStore(),
      });

      expect(service.resolveOnboardingCompleted()).toBe(false);

      await service.writeConfigPatchTargeted({
        onboarding: { completed: true, completedSource: "wizard" },
      });

      const onDisk = fs.readFileSync(configPath, "utf8");
      expect(onDisk).toContain("[onboarding]");
      expect(onDisk).toContain("completed = true");
      expect(onDisk).toContain('completed_source = "wizard"');

      const snapshot = await service.readSettingsProjection();
      expect(snapshot.onboarding.completed).toEqual({
        value: true,
        source: "config",
      });
      expect(snapshot.onboarding.completedSource).toEqual({
        value: "wizard",
        source: "config",
      });
      expect(service.resolveOnboardingCompleted()).toBe(true);
    });
  });

  it("leaves the file byte-identical when a patch sets values that already match", async () => {
    const root = createTempRoot();
    const configPath = path.join(root, "config.toml");
    const original = [
      "[messaging.telegram]",
      "enabled = true",
      "streaming_responses = false",
      "",
    ].join("\n");
    fs.writeFileSync(configPath, original, "utf8");

    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 0,
    });

    await service.writeConfigPatchTargeted({
      messaging: {
        telegram: {
          enabled: true,
          streamingResponses: false,
        },
      },
    });

    expect(fs.readFileSync(configPath, "utf8")).toBe(original);
  });
});

describe("OpenAI Decisions settings", () => {
  it("keeps the key in the secret store and shows the renderer only whether one is saved", async () => {
    const testKey = "sk-test-openai-decisions-settings-0123456789";
    const configPath = path.join(createTempRoot(), "config.toml");
    const service = new DesktopSettingsService({
      configPath, env: {}, secretStore: new MemoryDesktopSecretStore(),
    });
    expect((await service.readSettingsProjection()).models.openaiDecisions?.apiKey.configured).toBe(false);

    await service.replaceSecret("openaiDecisionsApiKey", testKey);
    await service.writeConfigPatchTargeted({
      models: { openaiDecisions: { organizationId: " org-fixture ", projectId: "proj_fixture" } },
    });
    const projection = await service.readSettingsProjection();
    expect(projection.models.openaiDecisions).toMatchObject({
      organizationId: "org-fixture",
      projectId: "proj_fixture",
      apiKey: { configured: true },
    });
    expect(JSON.stringify(projection)).not.toContain(testKey);
    expect(fs.readFileSync(configPath, "utf8")).not.toContain(testKey);
    expect(service.resolveOpenAIDecisionsSettings()).toEqual({
      organizationId: "org-fixture", projectId: "proj_fixture",
    });
    await expect(service.resolveOpenAIDecisionsApiKey()).resolves.toBe(testKey);
    // The Clef / Jev decision settings are untouched.
    expect(projection.models.decisionSecrets?.jevApiKey.configured).toBe(false);

    await service.writeConfigPatchTargeted({ models: { openaiDecisions: { projectId: "has space" } } });
    expect(service.resolveOpenAIDecisionsSettings()).toEqual({});
    expect(fs.readFileSync(configPath, "utf8")).not.toContain("organization_id");
  });

  it("takes the key from PWRAGENT_OPENAI_DECISIONS_API_KEY first, as pnpm dev:op supplies it", async () => {
    const envKey = "sk-test-openai-decisions-env-0123456789";
    const service = new DesktopSettingsService({
      configPath: path.join(createTempRoot(), "config.toml"),
      env: { PWRAGENT_OPENAI_DECISIONS_API_KEY: envKey },
      secretStore: new MemoryDesktopSecretStore(),
    });
    await service.replaceSecret("openaiDecisionsApiKey", "sk-test-openai-decisions-saved-0123456789").catch(() => undefined);
    await expect(service.resolveOpenAIDecisionsApiKey()).resolves.toBe(envKey);
    const projection = await service.readSettingsProjection();
    expect(projection.models.openaiDecisions?.apiKey).toMatchObject({ configured: true, source: "env", overriddenByEnv: true });
    expect(JSON.stringify(projection)).not.toContain(envKey);
  });
});
