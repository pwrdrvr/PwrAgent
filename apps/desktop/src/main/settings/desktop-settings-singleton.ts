import { applicationHost as app, secretEncryption as safeStorage, getOwnerHostServices, rendererSubscribers as subscribersForChannel } from "../owner-host";
import { setGitCommandResolver, setManagedGitSelectionResolver } from "../git-command";
import { setHostSpawnEnvResolver } from "../host-spawn-env";
import { codexAuthState } from "../codex-auth-state";
import { DesktopSettingsService } from "./desktop-settings-service";
import { createDesktopSecretStorage, getAppStateMode, releaseTelegramConnectionId, reserveTelegramConnectionId } from "../storage/desktop-settings-storage";
import { getDesktopMessagingPairingStore } from "../messaging/desktop-messaging-pairing-store";
import { resolveBootstrapProfilePath } from "../profile";
import {
  isE2eMemorySecretStorageEnabled,
  MemoryDesktopSecretStore,
} from "./desktop-secret-store";
import { ensureManagedCodexRuntime, retainManagedCodexCommand } from "../codex-managed-runtime";
import { ensureOpenAiCodexRuntime, retainOpenAiCodexCommand } from "../codex-openai-runtime";
import { resolveActiveManagedGrokCommand } from "../acp/grok-managed-runtime";
import { resolveActiveManagedOpenCodeCommand } from "../acp/opencode-managed-runtime";
import { SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL } from "../../shared/ipc";
import {
  disposeDesktopConfigStore,
  getDesktopConfigStore,
} from "./config-store/desktop-config-store-singleton";
import { resolveDesktopConfigPath } from "./desktop-config";
import { readEvalManagedRuntime } from "../eval-managed-runtime";
import { closeSharedCommandDiscovery } from "./command-discovery";
import { onManagedGitVerificationFailed } from "../managed-git-runtime";
import { setConfiguredWorktreeFolder } from "@pwragent/shared/worktree-paths";
import {
  registerProviderAutomationConditionalRule,
  setProviderAutomationGlobalDefaultResolver,
  setProviderAutomationPoliciesResolver,
} from "./provider-automation-policy-service";
import { createAntigravityAutomationPolicyRule } from "../acp/antigravity-automation-policy";
import { getAntigravityBillingDetector } from "../acp/antigravity-billing-singleton";
import { getAppleSpeechStatusCache } from "../apple-speech-transcription";

let unsubscribeAuth: (() => void) | undefined;
let unsubscribeManagedGitFailure: (() => void) | undefined;
let unsubscribeAntigravityBilling: (() => void) | undefined;
let unsubscribeAppleSpeech: (() => void) | undefined;
let unregisterAntigravityAutomationRule: (() => void) | undefined;
let desktopSettingsService: DesktopSettingsService | undefined;
let commandDiscoveryClosed = false;

export {
  disposeDesktopConfigStore,
  getDesktopConfigStore,
  getExistingDesktopConfigStore,
} from "./config-store/desktop-config-store-singleton";

export async function closeDesktopSettingsCommandDiscovery(): Promise<void> {
  commandDiscoveryClosed = true;
  await Promise.all([
    closeSharedCommandDiscovery(),
    desktopSettingsService?.closeCommandDiscovery(),
  ]);
}

export function initializeDesktopSettingsService(): DesktopSettingsService {
  if (!desktopSettingsService) {
    // In bootstrap mode the settings service reads/writes the
    // bootstrap profile's `config.toml`. On graduation the wizard
    // exports those values out of the bootstrap config and applies
    // them to the operator's chosen real profile before tearing the
    // bootstrap state down.
    const bootstrap = getAppStateMode() === "bootstrap";
    const configPath = bootstrap
      ? resolveBootstrapProfilePath("config.toml")
      : resolveDesktopConfigPath();
    const configStore = getDesktopConfigStore();
    // Memoize validation for this process. A rejected pin never falls back to
    // a downloaded binary, and both eval arms use the same managed release.
    let evalRuntime: ReturnType<typeof readEvalManagedRuntime> | undefined;
    const secretStore = isE2eMemorySecretStorageEnabled(
      process.env,
      app.isPackaged,
    )
      ? new MemoryDesktopSecretStore()
      : createDesktopSecretStorage(safeStorage);
    desktopSettingsService = new DesktopSettingsService({
      telegramPairingStorage: getDesktopMessagingPairingStore(),
      reserveTelegramConnectionId,
      releaseTelegramConnectionId,
      verifyTelegramConnectionToken: async (botToken) => {
        const provider = await import("@pwragent/messaging-provider-telegram");
        const result = await provider.validateCredentials({ botToken });
        return result.status === "ok" ? result.providerAccountId : undefined;
      },
      codexHome: getOwnerHostServices().runtimePolicy?.codexHome,
      defaultDeveloperMode: app.isPackaged === true ? false : true,
      configStore,
      retainCachedCodexCommand: async (command, channel) => {
        await retainManagedCodexCommand(command, {
          channel,
          requirePlatformSignature: app.isPackaged === true,
        });
        await retainOpenAiCodexCommand(command);
      },
      ensureOpenAiCodexRuntime: async ({ checkMode, signal }) =>
        await ensureOpenAiCodexRuntime({ checkMode, ...(signal ? { signal } : {}) }),
      ensureManagedCodexRuntime: async ({
        channel,
        checkMode,
        onBackgroundUpdate,
        signal,
      }) =>
        await (evalRuntime ??= readEvalManagedRuntime(app.isPackaged))
        ?? await ensureManagedCodexRuntime({
          channel,
          checkMode,
          onBackgroundUpdate,
          requirePlatformSignature: app.isPackaged === true,
          signal,
        }),
      resolveActiveManagedGrokCommand,
      resolveActiveManagedOpenCodeCommand,
      readAntigravityBillingStatus: () =>
        getAntigravityBillingDetector().getStatus({ canRefresh: true }),
      readAppleSpeechStatus: () =>
        getAppleSpeechStatusCache().getStatus({ canRefresh: true }),
      resolveAppVersion: () => app.getVersion(),
      secretStore,
      configPath,
      onManagedCodexRuntimeSwitchComplete: () => {
        for (const webContents of subscribersForChannel(
          SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL,
        )) {
          webContents.send(SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL);
        }
      },
      onStartupDiscoveryResult: () => {
        for (const webContents of subscribersForChannel(
          SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL,
        )) {
          webContents.send(SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL);
        }
      },
    });
    if (commandDiscoveryClosed) void desktopSettingsService.closeCommandDiscovery();
    const service = desktopSettingsService;
    setGitCommandResolver(() => service.resolveGitCommandPreference());
    setManagedGitSelectionResolver(() => service.resolveManagedGitSelection());
    setHostSpawnEnvResolver(() => service.resolveHostSpawnEnvAsync());
    setProviderAutomationGlobalDefaultResolver(() => service.resolveProviderAutomationGlobalDefault());
    setProviderAutomationPoliciesResolver(() => service.resolveProviderAutomationPolicies());
    const antigravityBillingDetector = getAntigravityBillingDetector();
    unregisterAntigravityAutomationRule = registerProviderAutomationConditionalRule(
      "acp:antigravity",
      createAntigravityAutomationPolicyRule(),
    );
    const announceRuntimeChange = (): void => {
      for (const webContents of subscribersForChannel(SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL)) {
        webContents.send(SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL);
      }
    };
    unsubscribeAuth = codexAuthState.subscribe(announceRuntimeChange);
    unsubscribeAntigravityBilling = antigravityBillingDetector.subscribe(announceRuntimeChange);
    unsubscribeAppleSpeech = getAppleSpeechStatusCache().subscribe(announceRuntimeChange);
    // The full check of the selected release runs after startup; when it
    // rejects the release, Settings must stop showing it as healthy.
    unsubscribeManagedGitFailure = onManagedGitVerificationFailed(() => {
      void service.refreshGitDiscovery().catch(() => undefined).finally(announceRuntimeChange);
    });
    configStore.subscribe(["general"], ({ values }) => {
      getOwnerHostServices().appearance.broadcast(values.general.appearance);
      getOwnerHostServices().appearance.syncDock(values.general.appearance);
    });
    getOwnerHostServices().appearance.syncDock(configStore.read("general").appearance);
    // Worktrees in the operator's folder carry no `.pwragent/worktrees` in
    // their path; path recognition needs to know where the folder is.
    const registerWorktreeFolder = () => setConfiguredWorktreeFolder(service.resolveWorktreeFolder()?.directory);
    configStore.subscribe(["worktrees"], registerWorktreeFolder);
    registerWorktreeFolder();
    configStore.subscribeUpdates(
      ({ version, configRevision, changedDomains }) => {
        const payload = {
          version,
          configRevision,
          changedDomains,
        };
        for (const webContents of subscribersForChannel(
          SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL,
        )) {
          webContents.send(SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL, payload);
        }
      },
    );
  }
  return desktopSettingsService;
}

export function disposeDesktopSettingsService(): void {
  unsubscribeAuth?.();
  unsubscribeAuth = undefined;
  unsubscribeManagedGitFailure?.();
  unsubscribeManagedGitFailure = undefined;
  unsubscribeAntigravityBilling?.();
  unsubscribeAntigravityBilling = undefined;
  unsubscribeAppleSpeech?.();
  unsubscribeAppleSpeech = undefined;
  unregisterAntigravityAutomationRule?.();
  unregisterAntigravityAutomationRule = undefined;
  desktopSettingsService = undefined;
  setConfiguredWorktreeFolder(undefined);
  commandDiscoveryClosed = false;
  setGitCommandResolver(undefined);
  setManagedGitSelectionResolver(undefined);
  setHostSpawnEnvResolver(undefined);
  setProviderAutomationGlobalDefaultResolver(undefined);
  setProviderAutomationPoliciesResolver(undefined);
  disposeDesktopConfigStore();
}

/** Only startOwnerServices constructs the process owner. */
export function getDesktopSettingsService(): DesktopSettingsService {
  if (!desktopSettingsService) throw new Error("getDesktopSettingsService is unavailable before startOwnerServices().");
  return desktopSettingsService;
}

export function resetDesktopSettingsServiceForTests(): void {
  disposeDesktopSettingsService();
}
