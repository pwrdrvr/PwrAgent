import { eligibleEmbeddingKey, embeddingConfigurationId, resolveEmbeddingSettings } from "../embeddings/embedding-config";
import { codexAgentToolsNativeIpcSupported } from "../agent-tools/codex-agent-tool-ipc-support";
import { randomBytes } from "node:crypto";
import { buildProviderAutomationStatus } from "@pwragent/owner-core/provider-automation-policy";
import {
  API_KEY_FEATURE_META,
  API_KEY_MAX_COUNT,
  apiKeySecretName,
  compatibleFeaturesForProvider,
  defaultAllowedFeaturesForProvider,
  computeApiKeySha256Prefix,
  deriveApiKeyFingerprint,
  detectApiKeyProvider,
  detectJwtExpiresAt,
  evaluateApiKeyEligibility,
  filterAllowedFeaturesForProvider,
  isApiKeyProvider,
  isApiKeySecretName,
  normalizeApiKeyExpiresAt,
  suggestApiKeyName,
  validateApiKeyBaseUrl,
  validateApiKeyName,
  validateApiKeyNote,
  validateApiKeyRawValue,
  validateOpenAiDashboardId,
  type ApiKeyFeatureId,
  type ApiKeyLastAuthError,
  type ApiKeyProvider,
  type ApiKeyRecord,
  type DesktopApiKeySnapshotEntry,
  type DesktopApiKeysSnapshot,
  type LegacyApiKeySlotStatus,
} from "@pwragent/shared/api-keys";
import {
  buildBindFeaturesPatch,
  buildClearInvalidBindingsPatch,
  collectApiKeyBindings,
  indexApiKeyBindings,
} from "./api-key-vault-helpers";
import {
  isOpenCodeStandaloneVaultRecord,
  readEligibleOpenCodeVaultEntries,
  resolveOpenCodeRuntimeConfigFromSettings,
  type OpenCodeRuntimeConfig,
  type OpenCodeVaultProviderInput,
} from "../acp/opencode-provider-config";
import { probeLocalModelContextWindow } from "../acp/local-model-server-probe";
import { verifyApiKey } from "./api-key-verifier";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  EMPTY_PROVIDER_AUTOMATION_POLICIES,
  normalizeProviderAutomationGlobalDefault,
  normalizeProviderAutomationPolicies,
  type DesktopProviderAutomationStatus,
  type ProviderAutomationGlobalDefaultMode,
  type ProviderAutomationPolicyTable,
} from "@pwragent/shared/provider-automation-policy";
import { getProviderAutomationConditionalRule } from "./provider-automation-policy-rules";
import { resolveDesktopProviderConcurrencyStatus } from "./provider-automation-policy-service";
import { assertHotCpuCaptureRules, primaryHotCpuRule } from "@pwragent/shared/hot-cpu-rules";
import { telegramBotAccountId } from "@pwragent/shared/messaging-id-validation";
import { createTelegramConnectionId, telegramConnectionSecretName } from "./telegram-connections-config";
import { publishTelegramConnection } from "./telegram-connection-migration";
import type { MessagingPairingStorage } from "@pwragent/owner-core/messaging-pairing-storage";
import { resolveHotCpuRules } from "../diagnostics/hot-cpu-profile-config";
import { CommandDiscoveryLifetime } from "./command-discovery-lifetime";
import {
  DEFAULT_FORGE_AGENT_TOOL_POLICY,
  FORGE_AGENT_TOOL_GROUPS,
  upsertForgeAgentToolRule,
  type ForgeAgentRuleAgent,
  type ForgeAgentToolAccess,
  type ForgeAgentToolPolicy,
  type ForgeAgentToolRule,
  type ForgeAgentToolRuleGroup,
} from "@pwragent/shared/contracts/forge-agent-tools";
import { DEFAULT_THREAD_TODO_MERGE_METHOD } from "@pwragent/shared/contracts/thread-todos";
import {
  codexModelProviderApiKeyEnv,
  filterProvidersForHarness,
  isValidCodexModelProviderId,
  type CodexModelProviderSettings,
} from "@pwragent/shared/codex-model-providers";
import {
  ensureCodexHomeOverlay,
  inspectCodexHomeOverlay,
  isSharedCodexHome,
  nodeCodexHomeOverlayFs,
  removeCodexHomeOverlay,
  type CodexHomeOverlayFs,
  type CodexHomeOverlayResult,
} from "./codex-home-overlay";
import {
  codexProviderHeaderEnv,
  codexProviderHeaderEnvNames,
  codexProviderHeaderEnvValue,
  type CodexProviderGatewayRequest,
  type CodexProviderHeader,
} from "@pwragent/shared/codex-provider-gateway";
import { mergeOutpostProviders } from "./outpost-model-providers";
import {
  isValidOutpostModelProxyId,
  outpostProxyGrantId,
  outpostProxyPeers,
  validateOutpostModelProxyPlaceholder,
  type DesktopOutpostModelProxySnapshotEntry,
  type OutpostModelProxyConfig,
} from "@pwragent/shared/outpost-model-proxy";
import { normalizeCheckoutHibernationPolicy } from "@pwragent/shared/checkout-hibernation-policy";
import { normalizeThreadArchivePolicy } from "@pwragent/shared/thread-archive-policy";
import { bundledGitDirectory, bundledGitExecutable, bundledGitLfsExecutable } from "../bundled-git";
import { getSelectedManagedGit } from "../git-command";
import { gitRuntimeEnvironment } from "../git-runtime";
import { createTokenMiserStorage } from "../storage/desktop-runtime-storage";
import {
  MATHOS_PLATFORM_DEFAULT_ORIGIN,
  resolveResearchHarnessSource,
  type ResearchHarnessConfig,
} from "@pwragent/shared/research-harness";
import { DECISION_LOCAL_DEFAULT_ENDPOINT } from "@pwragent/shared/decision-models";
import {
  DEFAULT_RATE_LIMIT_AUTO_CONTINUE,
  DEFAULT_TRANSIENT_ERROR_AUTO_RETRY,
  type DesktopTurnRecoverySettings,
} from "@pwragent/shared/turn-recovery";
import {
  DESKTOP_MARKDOWN_RENDERING_DEFAULTS,
  DESKTOP_UI_LAYOUT_DEFAULTS,
  type DesktopAppleSpeechStatus,
  type DesktopAudioTranscriptionProvider,
} from "@pwragent/shared/contracts/settings";
import {
  AGENT_NOTIFICATION_LIMITS_DEFAULT,
  type AgentNotificationLimits,
} from "@pwragent/shared/contracts/scheduled-thread-actions";
import { FORGE_PRODUCTS, type ForgeKind } from "@pwragent/shared/forge-product";
import { codexAuthState } from "../codex-auth-state";
import type {
  ApiKeyMutationResponse,
  CreateApiKeyRequest,
  DeleteApiKeyRequest,
  DesktopAppearanceDensity,
  PromoteLegacyApiKeyRequest,
  RotateApiKeyRequest,
  TestApiKeyRequest,
  TestApiKeyResponse,
  UpdateApiKeyRequest,
  DesktopDarkTheme,
  DesktopLightTheme,
  DesktopAppearanceTheme,
  DesktopTextSize,
  DesktopContextMoonStyle,
  DesktopFollowUpBehavior,
  DesktopTerminalDock,
  DesktopAgentNotificationPolicy,
  DesktopAppearanceFonts,
  DesktopSpendAlertPolicy,
  DesktopToolOutputAlertPolicy,
  DesktopApplicationsSnapshot,
  DesktopChatReplyComposer,
  DesktopAuthorizedContact,
  DesktopTelegramPairingGrants,
  DesktopTelegramConnection,
  SaveTelegramConnectionRequest,
  DesktopCodexAuthOverlayProfileStatus,
  DesktopCodexAuthProfileCandidate,
  DesktopCodexAuthProfileDiscoverySnapshot,
  DesktopCodexCandidateSource,
  DesktopCodexDiscoverySnapshot,
  DesktopCodexVersionAdvisory,
  DesktopCodexProfileModel,
  DesktopFederationMode,
  DesktopFederationProtocolMode,
  DesktopFederationVpnPreference,
  DesktopPwrDrvrConnectRoute,
  DesktopGitDiscoverySnapshot,
  DesktopGitRuntimeChoice,
  DesktopManagedGitSnapshot,
  ManagedGitActionRequest,
  DesktopHotCpuProfileStartDelayMs,
  DesktopHotCpuProfileTriggerMode,
  DesktopIntegratedTerminalWindowsShell,
  DesktopMessagingAuthorizationMode,
  DesktopMessagingFullAccessWarningGlobalPolicy,
  DesktopMessagingImageProfile,
  DesktopMessagingSettingsProjection,
  DesktopMessagingResponseMode,
  DesktopMessagingSlackChannelUserAccessMode,
  DesktopMessagingSlackDmAccessMode,
  DesktopMessagingSlackGroupDmAccessMode,
  DesktopOnboardingCompletedSource,
  DesktopOnboardingSnapshot,
  DesktopSettingsConfigPatch,
  DesktopSettingsSecretName,
  DesktopSettingsSecretState,
  DesktopSettingsSnapshot,
  DesktopSettingsValue,
  DesktopUpdateChannel,
  DesktopUpdateSelectionSource,
  DesktopUpdateSettingsSnapshot,
  DesktopUpdateTrain,
  DesktopWorktreeFolder,
  DesktopWorktreeStorageLocation,
  ManagedCodexTrackLookup,
} from "@pwragent/shared/contracts/settings";
import type {
  DesktopHelperModelSettings,
  DesktopTaskMonitorModelChoice,
} from "@pwragent/shared/helper-models";
import type {
  AntigravityBillingDetectionStatus,
} from "@pwragent/shared/antigravity-billing";
import type { DesktopAutoCompactionRule } from "@pwragent/shared/auto-compaction";
import type { DesktopDecisionModelSettings, DecisionProviderId } from "@pwragent/shared/decision-models";
import type { FederationPeerRole } from "@pwragent/shared/contracts/federation";
import type { MessagingToolUpdateMode } from "@pwragent/shared/contracts/messaging";
import type { ThreadTodoMergeMethod } from "@pwragent/shared/contracts/thread-todos";
import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { accessSync, constants, statSync } from "node:fs";
import { readManagedCodexTrackTags, retainManagedCodexCommand } from "../codex-managed-runtime";
import { managedCodexTagForCommand } from "../codex-build-channel";
import {
  applyOpenAiCodexFallback,
  openAiCodexVersionForCommand,
  type OpenAiCodexCheckMode,
  type OpenAiCodexRuntime,
} from "../codex-openai-runtime";
import { buildCodexVersionAdvisory } from "./codex-version-advisory";
import type { CodexUpdateTarget } from "../../shared/codex-user-update";
import path from "node:path";
import {
  DEFAULT_BACKGROUND_PR_POLLING,
  DEFAULT_MERGE_CONFLICT_WORKFLOW,
  DEFAULT_PR_AUTO_DISPATCH_ALLOWED,
  DEFAULT_PR_AUTO_DISPATCH_BUDGET_CAPACITY,
  DEFAULT_PR_AUTO_DISPATCH_BUDGET_REFILL_PER_MINUTE,
  DEFAULT_PR_AUTO_DISPATCH_ENABLED_FOR_NEW_THREADS,
  DEFAULT_PAUSE_PR_AUTO_DISPATCH_WHEN_BUDGET_EMPTY,
  DEFAULT_WATCH_MERGE_BUILDS,
  DESKTOP_APPEARANCE_DENSITY_DEFAULT,
  DESKTOP_DARK_THEME_DEFAULT,
  DESKTOP_LIGHT_THEME_DEFAULT,
  DESKTOP_APPEARANCE_THEME_DEFAULT,
  DESKTOP_TEXT_SIZE_DEFAULT,
  DESKTOP_APPEARANCE_FONTS_DEFAULT,
  DESKTOP_CONTEXT_MOON_STYLE_DEFAULT,
  DESKTOP_FOLLOW_UP_BEHAVIOR_DEFAULT,
  DESKTOP_TERMINAL_DOCK_DEFAULT,
  DESKTOP_SPEND_ALERT_POLICY_DEFAULT,
  DESKTOP_TOOL_OUTPUT_ALERT_POLICY_DEFAULT,
  DESKTOP_CHAT_REPLY_COMPOSER_DEFAULT,
  DESKTOP_CODEX_PROFILE_MODEL_DEFAULT,
  DESKTOP_FEDERATION_MODE_DEFAULT,
  DESKTOP_FEDERATION_PROTOCOL_MODE_DEFAULT,
  DESKTOP_HOT_CPU_PROFILE_SLOWBURN_THRESHOLD_DEFAULT_PERCENT,
  DESKTOP_HOT_CPU_PROFILE_START_DELAY_DEFAULT_MS,
  DESKTOP_HOT_CPU_PROFILE_TRIGGER_MODE_DEFAULT,
  DESKTOP_INTEGRATED_TERMINAL_WINDOWS_SHELL_DEFAULT,
  resolveDesktopUpdateSelection,
  DESKTOP_WORKTREE_STORAGE_DEFAULT,
  MANAGED_CODEX_BUILD_CHANNEL_DEFAULT,
  MANAGED_GIT_BUILD_CHANNEL_DEFAULT,
  parseDesktopUpdateChannel,
  MAX_PR_AUTO_DISPATCH_BUDGET_CAPACITY,
  MAX_PR_AUTO_DISPATCH_BUDGET_REFILL_PER_MINUTE,
  MAX_REPEATED_LARGE_OUTPUT_CALLS,
  MAX_REPEATED_LARGE_OUTPUT_PERCENT,
  isMessagingRuntimeSecret,
  MAX_SPEND_ALERT_THRESHOLD_USD,
  MAX_AGENT_NOTIFICATION_BOUND,
  MIN_PR_AUTO_DISPATCH_BUDGET_CAPACITY,
  MIN_PR_AUTO_DISPATCH_BUDGET_REFILL_PER_MINUTE,
  MIN_REPEATED_LARGE_OUTPUT_CALLS,
  MIN_REPEATED_LARGE_OUTPUT_PERCENT,
  MIN_SPEND_ALERT_THRESHOLD_USD,
} from "@pwragent/shared/contracts/settings";
import {
  SLACK_CHANNEL_AUTHORIZATION_MODE_DEFAULT,
  SLACK_CHANNEL_USER_ACCESS_MODE_DEFAULT,
  SLACK_DM_ACCESS_MODE_DEFAULT,
  SLACK_GROUP_DM_ACCESS_MODE_DEFAULT,
  SLACK_TEAM_AUTHORIZATION_MODE_DEFAULT,
} from "@pwragent/messaging-interface";
import { DEFAULT_PASTED_IMAGE_MAX_PATCHES } from "../../shared/image-normalization";
import {
  generateFederationIdentityKeyPair,
  publicKeyPemFromPrivateKey,
  type FederationIdentityKeyPair,
} from "../federation/federation-identity";
import {
  generateFederationNoiseStaticKeyPair,
  noisePublicKeyBase64FromPrivateBase64,
  type FederationNoiseStaticKeyPair,
} from "../federation/federation-noise";

import {
  DEFAULT_GITHUB_ENTERPRISE_HOSTS,
  resolveDesktopConfigPath,
  userHomeWorktreesRoot,
  type DesktopConfigWriteGuard,
  type DesktopSettingsConfig,
} from "./desktop-config";
import { factoryDecisionBinding, type FactorySetupFleetScope } from "./factory-project-automation";
import { DesktopConfigStore } from "./config-store/desktop-config-store";
import type { ConfigUpdateResult } from "./config-store/desktop-config-store";
import {
  CONFIG_DOMAIN_KEYS,
  resolveProviderAutomationGlobalDefault,
  resolveSpendAlertPolicy,
  resolveToolOutputAlertPolicy,
  type ConfigDomainMap,
  type ProviderProjection,
} from "./config-store/config-domains";
import { resolveRuntimeMessagingOverride } from "../runtime-flags";
import {
  resolveMessagingSettingsDomain,
  slackAppNameSetting,
} from "../messaging/messaging-settings-domain";
import type { DesktopSecretStore } from "./desktop-secret-store";
import {
  CHAT_REPLY_COMPOSER_ENV,
  ACP_AGENTS_ANTIGRAVITY_CLI_PATH_ENV,
  ACP_AGENTS_GEMINI_CLI_PATH_ENV,
  ACP_AGENTS_GROK_CLI_PATH_ENV,
  ACP_AGENTS_KIMI_CLI_PATH_ENV,
  ACP_AGENTS_OPENCODE_CLI_PATH_ENV,
  ACP_AGENTS_QWEN_CLI_PATH_ENV,
  CODEX_COMMAND_ENV,
  DISCORD_APPLICATION_ID_ENV,
  DISCORD_AUTHORIZED_GUILDS_ENV,
  DISCORD_AUTHORIZED_USER_IDS_ENV,
  DISCORD_BOT_TOKEN_ENV,
  DISCORD_ENABLED_ENV,
  DISCORD_STREAMING_RESPONSES_ENV,
  FEISHU_APP_ID_ENV,
  FEISHU_APP_SECRET_ENV,
  FEISHU_AUTHORIZED_CHATS_ENV,
  FEISHU_AUTHORIZED_TENANTS_ENV,
  FEISHU_AUTHORIZED_USER_IDS_ENV,
  FEISHU_CALLBACK_BASE_URL_ENV,
  FEISHU_ENABLED_ENV,
  FEISHU_ENCRYPT_KEY_ENV,
  FEISHU_INBOUND_MODE_ENV,
  FEISHU_REGISTER_SLASH_COMMANDS_ENV,
  FEISHU_SLASH_COMMAND_PREFIX_ENV,
  FEISHU_STREAMING_RESPONSES_ENV,
  FEISHU_TENANT_REGION_ENV,
  FEISHU_TENANT_URL_ENV,
  FEISHU_VERIFICATION_TOKEN_ENV,
  GH_COMMAND_ENV,
  GH_ENABLED_ENV,
  GLAB_COMMAND_ENV,
  GLAB_ENABLED_ENV,
  GLAB_HOST_ENV,
  LINE_AUTHORIZED_GROUPS_ENV,
  LINE_AUTHORIZED_ROOMS_ENV,
  LINE_AUTHORIZED_USER_IDS_ENV,
  LINE_BOT_USER_ID_ENV,
  LINE_CALLBACK_BASE_URL_ENV,
  LINE_CHANNEL_ACCESS_TOKEN_ENV,
  LINE_CHANNEL_SECRET_ENV,
  LINE_ENABLED_ENV,
  LINE_STREAMING_RESPONSES_ENV,
  LINE_WEBHOOK_URL_ENV,
  MATTERMOST_AUTHORIZED_CONVERSATIONS_ENV,
  MATTERMOST_AUTHORIZED_TEAMS_ENV,
  MATTERMOST_AUTHORIZED_USER_IDS_ENV,
  MATTERMOST_BOT_TOKEN_ENV,
  MATTERMOST_CALLBACK_BASE_URL_ENV,
  MATTERMOST_CALLBACK_HMAC_SECRET_ENV,
  MATTERMOST_ENABLED_ENV,
  MATTERMOST_REGISTER_SLASH_COMMANDS_ENV,
  MATTERMOST_SERVER_URL_ENV,
  MATTERMOST_SLASH_COMMAND_PREFIX_ENV,
  MATTERMOST_STREAMING_RESPONSES_ENV,
  MESSAGING_ATTACHMENT_MAX_BYTES_ENV,
  MESSAGING_ATTACHMENT_MAX_COUNT_ENV,
  MESSAGING_INPUT_DEBOUNCE_MS_ENV,
  SLACK_APP_TOKEN_ENV,
  SLACK_AUTHORIZED_USER_IDS_ENV,
  SLACK_AUTHORIZED_WORKSPACES_ENV,
  SLACK_BOT_TOKEN_ENV,
  SLACK_ENABLED_ENV,
  SLACK_INBOUND_MODE_ENV,
  SLACK_REGISTER_SLASH_COMMANDS_ENV,
  SLACK_SIGNING_SECRET_ENV,
  SLACK_SLASH_COMMAND_PREFIX_ENV,
  SLACK_STREAMING_RESPONSES_ENV,
  SLACK_WORKSPACE_URL_ENV,
  TELEGRAM_AUTHORIZED_SUPERGROUPS_ENV,
  TELEGRAM_AUTHORIZED_USER_IDS_ENV,
  TELEGRAM_BOT_TOKEN_ENV,
  OPENAI_DECISIONS_API_KEY_ENV,
  TELEGRAM_ENABLED_ENV,
  TELEGRAM_STREAMING_RESPONSES_ENV,
  readEnvBoolean,
  readEnvInteger,
  readEnvList,
  readEnvMessagingImageProfile,
  readEnvMessagingPdfProfile,
  readEnvString,
  readEnvWorktreeStorage,
} from "./desktop-settings-env";
import {
  TOKEN_MISER_ACTIVATION_FILENAME,
  TOKEN_MISER_DIAGNOSTICS_DIRNAME,
  type TokenMiserActivationStatus,
} from "../token-miser/token-miser-types";
import type { TokenMiserStore } from "../token-miser/token-miser-store";
import {
  discoverCodexAuthProfiles,
  readCommandVersion,
  resolveCodexHomeForProfile,
  resolveDefaultCodexHome,
  type ResolvedCodexCommandCandidate,
} from "@pwrdrvr/codex-discovery";
import { discoverDesktopApplications, withApplicationIcons } from "./application-discovery";
import { GIT_COMMAND_ENV, discoverGitCommands } from "./git-discovery";
import {
  cancelManagedGitInstall,
  checkManagedGitReleases,
  installManagedGit,
  listManagedGitGenerations,
  managedGitInstallInProgress,
  managedGitResolutionFailure,
  managedGitSupported,
  MANAGED_GIT_CHECK_TTL_MS,
  noteManagedGitVerified,
  pruneManagedGitGenerations,
  readManagedGitCheck,
  removeManagedGitGeneration,
  resolveManagedGitRuntime,
  verifyManagedGitGeneration,
  BUNDLED_GIT_VERSION,
} from "../managed-git-runtime";
import {
  currentGitRuntimeChoice,
  decodeGitRuntimeChoice,
  gitRuntimeSelectionPatch,
  managedGenerationsNamed,
  readProfileManagedGitSelections,
} from "./managed-git-selection";
import { resolvePwragentRoot } from "../profile";
import { discoverGlabCommands } from "./glab-discovery";
import { discoverGhCommands } from "./gh-discovery";
import { getMainLogger } from "../log";
import { buildPwrAgentChildProcessEnv } from "../child-process-env";
import {
  DEFAULT_NETWORK_PROXY_MODE,
  NETWORK_PROXY_KINDS,
  applyNetworkProxyEnvironment,
  describeProxyEnvironment,
  networkProxyCacheKey,
  networkProxyUrlFor,
  redactUrlCredentials,
  validateProxyUrl,
  type NetworkProxyKind,
  type NetworkProxyPasswords,
  type NetworkProxySettings,
} from "@pwragent/shared/network-proxy";
import {
  NETWORK_PROXY_PASSWORD_SECRETS,
  type DesktopNetworkSettingsSnapshot,
  type DesktopObservabilitySettingsSnapshot,
} from "@pwragent/shared/contracts/settings";
import {
  clampOtlpExportIntervalMs,
  describeOtlpEndpointRejection,
  normalizeOtlpEndpoint,
  OTLP_EXPORT_ALLOW_REMOTE_ENV,
  OTLP_EXPORT_ENDPOINT_ENV,
  OTLP_EXPORT_INTERVAL_MS_ENV,
} from "@pwragent/shared/otlp-export";
import {
  assertNetworkProxyPatch,
  resolveNetworkProxySettings,
} from "./network-proxy-config";
// Login-shell PATH hydration is now shared via @pwrdrvr/agent-transport (it was
// extracted FROM this file). Behavior-identical: same `mergeLoginShellEnvIntoEnv`
// shape + the `resolveShellEnv` test seam; the kit takes an injected logger
// (passed below) where the in-tree copy hardcoded `getMainLogger`.
import { mergeLoginShellEnvIntoEnv } from "@pwrdrvr/agent-transport";
import {
  CODEX_DISCOVERY_NOT_INSTALLED_TTL_MS,
  CODEX_DISCOVERY_SUCCESS_TTL_MS,
  CodexDiscoveryCoordinator,
} from "../codex-discovery-coordinator";
import {
  assertProviderDiscoveryPermit,
  type ProviderDiscoveryPermit,
} from "./provider-discovery-permit";
import { providerLastKnownGoodMatchesConfig } from "./config-store/config-domains";
import type { ProviderEnvOverlay } from "@pwragent/shared/provider-env-overlays";
import {
  providerEnvOverlayRevision,
  resolveProviderEnvOverlay,
  wholeProviderEnvOverlay,
  type ProviderEnvOverlayResolution,
  type ResolvedProviderEnvOverlay,
} from "./provider-env-overlay-resolver";
import type {
  ManagedCodexCheckMode,
  ManagedCodexRuntime,
} from "../codex-managed-runtime";
import {
  DEFAULT_CODEX_APP_SERVER_RECYCLE_SETTINGS,
  type CodexAppServerRecycleSettings,
} from "../codex-app-server/app-server-recycle-policy";

const LOGIN_SHELL_ENV_MARKER_START = "__PWRAGENT_LOGIN_SHELL_ENV_START__";
const LOGIN_SHELL_ENV_MARKER_END = "__PWRAGENT_LOGIN_SHELL_ENV_END__";
const LOGIN_SHELL_ENV_TIMEOUT_MS = 2_500;
const LOGIN_SHELL_ENV_MAX_BUFFER = 1024 * 1024;

// Codex home/profile paths come back from `@pwrdrvr/codex-discovery` via
// `path.join`/`path.resolve`, which emit backslashes on Windows
// (`C:\Users\…\.codex\profiles\work`). These strings are surfaced as
// stable directory identifiers in the settings snapshot, so normalize them
// to forward slashes on all platforms. No-op on POSIX (no backslashes to
// replace); on Windows this keeps `effectiveCodexHome`/`profileRoot`/
// per-profile `codexHome` identifiers consistent with the rest of the app's
// forward-slashed directory ids. This only touches the returned identifier
// strings — the discovery package still does its fs reads against the
// native (possibly backslashed) paths internally.
function toForwardSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

function normalizeCodexProfilesSnapshot(
  snapshot: DesktopCodexAuthProfileDiscoverySnapshot,
): DesktopCodexAuthProfileDiscoverySnapshot {
  return {
    ...snapshot,
    profileRoot: toForwardSlashes(snapshot.profileRoot),
    effectiveCodexHome: toForwardSlashes(snapshot.effectiveCodexHome),
    profiles: snapshot.profiles.map((profile) => ({
      ...profile,
      codexHome: toForwardSlashes(profile.codexHome),
    })),
  };
}

type DesktopSettingsServiceOptions = {
  /** Filesystem for shared-history links; tests inject an in-memory one. */
  codexHomeOverlayFs?: CodexHomeOverlayFs;
  telegramPairingStorage?: Pick<MessagingPairingStorage, "readTelegramGrants" | "dismissTelegramGrantWarning">;
  reserveTelegramConnectionId?: (attempt: string, proposedId: string) => string;
  releaseTelegramConnectionId?: (attempt: string, id: string) => void;
  verifyTelegramConnectionToken?: (token: string) => Promise<string | undefined>;
  tokenMiserStore?: TokenMiserStore;
  codexHome?: string;
  codexDiscoveryCoordinator?: Pick<
    CodexDiscoveryCoordinator,
    "discover" | "invalidate" | "resolve"
  > & Partial<Pick<CodexDiscoveryCoordinator, "peek">>;
  configPath?: string;
  configStore?: DesktopConfigStore;
  defaultDeveloperMode?: boolean;
  retainCachedCodexCommand?: (command: string, channel?: DesktopUpdateChannel) => Promise<void>;
  ensureManagedCodexRuntime?: (options: {
    channel: DesktopUpdateChannel;
    checkMode: ManagedCodexCheckMode;
    onBackgroundUpdate?: (runtime: ManagedCodexRuntime) => Promise<void>;
    signal?: AbortSignal;
  }) => Promise<ManagedCodexRuntime>;
  /**
   * OpenAI's own Codex, installed by PwrAgent for an operator who has no
   * working one. Absent in tests that do not exercise it.
   */
  ensureOpenAiCodexRuntime?: (options: {
    checkMode: OpenAiCodexCheckMode;
    signal?: AbortSignal;
  }) => Promise<OpenAiCodexRuntime | undefined>;
  resolveActiveManagedGrokCommand?: () => string | undefined;
  resolveActiveManagedOpenCodeCommand?: () => string | undefined;
  readAntigravityBillingStatus?: () => AntigravityBillingDetectionStatus;
  readAppleSpeechStatus?: () => DesktopAppleSpeechStatus;
  env?: NodeJS.ProcessEnv;
  argv?: readonly string[];
  secretStore: DesktopSecretStore;
  now?: () => number;
  resolveCodexShellEnv?: (
    env: NodeJS.ProcessEnv
  ) => NodeJS.ProcessEnv | undefined;
  appVersion?: string;
  resolveAppVersion?: () => string;
  /**
   * Side-effect hook invoked from `writeConfigPatch` whenever a write
   * touched `[general.appearance]`. The production wiring routes this
   * to `broadcastAppearanceChange` so secondary windows (changelog,
   * app-log, license, messaging activity) can re-apply
   * `<html data-theme/data-density>` live. Tests can omit it (or
   * provide a spy) without coupling the service to the window layer.
   */
  onAppearanceChange?: (appearance: {
    theme: DesktopAppearanceTheme;
    darkTheme: DesktopDarkTheme;
    lightTheme: DesktopLightTheme;
    density: DesktopAppearanceDensity;
    sidebarTextSize: DesktopTextSize;
    transcriptTextSize: DesktopTextSize;
    calmMotion: boolean;
    fonts: DesktopAppearanceFonts;
  }) => void;
  onManagedCodexRuntimeSwitchComplete?: () => void;
  /**
   * Invoked when a startup discovery leg that `readSettingsProjection` does
   * not wait for (git, the desktop-application scan) publishes its result.
   * A window reads settings once when it mounts, so one that read while the
   * leg was still probing holds its empty result until told to read again.
   * The production wiring broadcasts the settings-runtime-changed event.
   */
  onStartupDiscoveryResult?: () => void;
};

export const MANAGED_CODEX_UPDATE_POLL_INTERVAL_MS = 60 * 60_000;

export type ManagedCodexSelectionChange = {
  enabled: boolean;
  reason: "availability" | "update";
  runtime?: ManagedCodexRuntime;
};

/** Reads shared while resolving several providers' gateway headers. */
type GatewayResolution = {
  /** Vault secrets by API key id. */
  secrets: Map<string, string | undefined>;
  spawnEnv?: NodeJS.ProcessEnv;
};

type ConfigReadResult = {
  config: DesktopSettingsConfig;
  error?: string;
};

function providerConfigSection(provider: ProviderProjection): {
  cliPath?: string;
  enabled?: boolean;
} {
  return {
    enabled: provider.configured.enabled,
    ...(provider.configured.commandOverride
      ? { cliPath: provider.configured.commandOverride }
      : {}),
  };
}

/**
 * PwrAgent's own Codex build is wanted when Token Miser needs it or the
 * operator asked for it. One rule for every reader, so the write transition
 * and the startup resolver cannot disagree with the settings projection.
 */
function isManagedCodexWanted(
  tokenMiserEnabled: boolean,
  managedBuilds: boolean,
): boolean {
  return tokenMiserEnabled || managedBuilds;
}

/** What each track resolved to at the last release check, for the track control. */
function managedCodexTrackTags(runtime: ManagedCodexRuntime): {
  latestTag?: string;
  prereleaseTag?: string;
} {
  return {
    ...(runtime.metadata.latestTag
      ? { latestTag: runtime.metadata.latestTag }
      : {}),
    ...(runtime.metadata.prereleaseTag
      ? { prereleaseTag: runtime.metadata.prereleaseTag }
      : {}),
  };
}

function codexDiscoveryFromProvider(
  provider: ProviderProjection,
): DesktopCodexDiscoverySnapshot {
  const lastKnownGood = providerLastKnownGoodMatchesConfig(provider)
    ? provider.lastKnownGood
    : undefined;
  const selectedCommand = lastKnownGood?.selectedCommand;
  const sourceIsValid = (
    source: string,
  ): source is DesktopCodexCandidateSource =>
    source === "env"
    || source === "config"
    || source === "path"
    || source === "application";
  const candidates = (lastKnownGood?.candidates ?? [])
    .filter((candidate) => sourceIsValid(candidate.source))
    .map((candidate) => ({
      command: candidate.command,
      source: candidate.source as DesktopCodexCandidateSource,
      executable: !candidate.failureReason,
      selected: candidate.command === selectedCommand,
      ...(candidate.version ? { version: candidate.version } : {}),
      ...(candidate.failureReason
        ? { failureReason: candidate.failureReason }
        : {}),
    }));
  return {
    candidates,
    ...(selectedCommand ? { selectedCommand } : {}),
    ...(provider.validation.error ? { error: provider.validation.error } : {}),
  };
}

function emptyApplicationsSnapshot(): DesktopApplicationsSnapshot {
  return {
    editors: [],
    terminals: [],
    preferredEditorId: { value: "", source: "default" },
    preferredTerminalId: { value: "", source: "default" },
    gh: {
      enabled: { value: false, source: "default" },
      path: { value: "", source: "default" },
      discovery: { candidates: [] },
    },
    git: {
      path: { value: "", source: "default" },
      discovery: { candidates: [] },
    },
  };
}

const DEFAULT_MESSAGING_INPUT_DEBOUNCE_MS = 500;
/** The credential each messaging provider cannot connect without. */
const MESSAGING_PROVIDER_CREDENTIALS = [
  ["telegram", "telegramBotToken", TELEGRAM_BOT_TOKEN_ENV],
  ["discord", "discordBotToken", DISCORD_BOT_TOKEN_ENV],
  ["mattermost", "mattermostBotToken", MATTERMOST_BOT_TOKEN_ENV],
  ["slack", "slackBotToken", SLACK_BOT_TOKEN_ENV],
  ["feishu", "feishuAppSecret", FEISHU_APP_SECRET_ENV],
  ["line", "lineChannelAccessToken", LINE_CHANNEL_ACCESS_TOKEN_ENV],
] as const;
const MAX_MESSAGING_INPUT_DEBOUNCE_MS = 5_000;
const DEFAULT_HOT_CPU_HEAP_SNAPSHOT_LIMIT = 2;
const MIN_HOT_CPU_HEAP_SNAPSHOT_LIMIT = 2;
const MAX_HOT_CPU_HEAP_SNAPSHOT_LIMIT = 3;

/**
 * Feature gate for the deferred Codex `listThreads` probe.
 *
 * When `false` (current default), `isCodexBootstrapDeferred()` always
 * returns `false` regardless of what's persisted under `[onboarding]` in
 * the per-profile `config.toml`. Brand-new profiles still receive their
 * Codex thread list at startup exactly as they did before this gate
 * landed; the `[onboarding] completed = false` marker is written to disk
 * but has no read-side effect.
 *
 * Flip to `true` in the first-run wizard PR (#491) once the wizard UI
 * is in place to drive the operator through Shared / Isolated / Multiple
 * and call `completeOnboardingCodexBootstrap()`. Until then this stays
 * dormant so a fresh profile created via Settings → Profiles (or
 * `PWRAGENT_PROFILE=<new>`) without the wizard does not get stranded
 * with an empty sidebar.
 *
 * Tests that exercise the gate's effect inject `isCodexBootstrapDeferred`
 * directly via the backend-registry constructor option or mock the
 * settings singleton, so this constant does not block test coverage.
 */
// Flipped on rebase by the first-run wizard PR (#491) to activate the
// gate. With the wizard now shipping, brand-new profiles get a deferred
// Codex `listThreads` probe until the operator clicks Finish or Skip and
// the wizard calls `completeOnboardingCodexBootstrap`. Pre-existing
// profiles read as `completedSource = "migrated"` and bypass the gate.
export const ONBOARDING_CODEX_GATE_ENABLED = true;
const FEISHU_DEFAULT_TENANT_URL = "https://open.feishu.cn";
const LARK_DEFAULT_TENANT_URL = "https://open.larksuite.com";
const FEISHU_DEFAULT_CALLBACK_BASE_URL = "http://127.0.0.1:47823";
const settingsLog = getMainLogger("pwragent:settings");

function clampInteger(value: number, maxValue: number): number {
  return Math.min(Math.max(value, 0), maxValue);
}

function defaultLoginShellCandidates(env: NodeJS.ProcessEnv): string[] {
  return [
    env.SHELL?.trim(),
    "/bin/zsh",
    "/bin/bash",
    "/bin/sh",
  ].filter((shell): shell is string => Boolean(shell));
}

function extractMarkedEnv(output: string): NodeJS.ProcessEnv | undefined {
  const lines = output.split(/\r?\n/);
  const startIndex = lines.indexOf(LOGIN_SHELL_ENV_MARKER_START);
  const endIndex = lines.indexOf(LOGIN_SHELL_ENV_MARKER_END);
  if (startIndex === -1 || endIndex === -1 || endIndex <= startIndex) {
    return undefined;
  }

  const shellEnv: NodeJS.ProcessEnv = {};
  for (const line of lines.slice(startIndex + 1, endIndex)) {
    const equalsIndex = line.indexOf("=");
    if (equalsIndex <= 0) {
      continue;
    }
    shellEnv[line.slice(0, equalsIndex)] = line.slice(equalsIndex + 1);
  }
  return shellEnv;
}

async function resolveInteractiveLoginShellEnvAsync(
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<NodeJS.ProcessEnv | undefined> {
  if (process.platform === "win32") {
    return undefined;
  }

  const command = [
    `command printf '${LOGIN_SHELL_ENV_MARKER_START}\\n'`,
    "command env",
    `command printf '${LOGIN_SHELL_ENV_MARKER_END}\\n'`,
  ].join("; ");
  const failures: Array<{ error: string; shell: string }> = [];

  for (const shell of defaultLoginShellCandidates(env)) {
    if (signal.aborted) return undefined;
    try {
      let retired!: Promise<void>;
      const result = await new Promise<{ error: Error | null; stdout: string }>((resolve) => {
        // Admission is cancellable; an admitted shell keeps its normal timeout
        // and retires gracefully. An AbortSignal callback can precede close.
        const child = execFile(
          shell,
          ["-ilc", command],
          {
            encoding: "utf8",
            env: buildPwrAgentChildProcessEnv(env),
            maxBuffer: LOGIN_SHELL_ENV_MAX_BUFFER,
            timeout: LOGIN_SHELL_ENV_TIMEOUT_MS,
          },
          (error, stdout) => {
            resolve({ error, stdout });
          },
        );
        retired = new Promise<void>((resolve) => { child.once("close", () => resolve()); });
      });
      // Even an error callback must join the actual process and stdio lifetime.
      await retired;
      if (result.error) throw result.error;
      const shellEnv = extractMarkedEnv(result.stdout);
      if (shellEnv) {
        return buildPwrAgentChildProcessEnv(shellEnv);
      }
      failures.push({ shell, error: "missing env markers" });
    } catch (error) {
      failures.push({
        shell,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (signal.aborted) return undefined;
  getMainLogger("pwragent:shell-environment").warn("login-shell-env-failed", {
    failures,
  });
  return undefined;
}

/**
 * Whether a forge CLI is actually usable on this machine.
 *
 * Discovery lists every path it probed, executable or not, so a bare
 * `candidates.length > 0` would call a machine "has glab" on the strength
 * of the paths we looked in. Only an executable candidate counts.
 */
function forgeCliPresent(
  discovery: { candidates: Array<{ executable: boolean }> } | undefined,
): boolean {
  return discovery?.candidates.some((candidate) => candidate.executable) === true;
}

const EMPTY_AUTO_COMPACTION_RULES: readonly DesktopAutoCompactionRule[] = [];

export class DesktopSettingsService {
  private readonly commandDiscoveryLifetime = new CommandDiscoveryLifetime();

  closeCommandDiscovery(): Promise<void> {
    return this.commandDiscoveryLifetime.close();
  }

  private tokenMiserUsageStore?: TokenMiserStore;
  private readonly env: NodeJS.ProcessEnv;
  private readonly argv: readonly string[];
  private readonly configPath: string;
  private readonly configStore: DesktopConfigStore;
  private readonly configWriteListeners = new Set<() => void>();
  private pinnedCodexAgentToolsNativeIpc?: boolean;
  /** Serializes read-modify-write updates of the forge tool rules list. */
  private forgeAgentToolRuleWrites: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;
  private readonly startupCodexHome?: string;
  private loggedObsoleteComposerConfig = false;
  private loggedObsoleteComposerEnv = false;
  // Git/applications discovery remains process-lifetime memoized. Codex uses a
  // bounded coordinator shared with app-server launch so Settings and launch
  // cannot select different binaries.
  // Scoped to the cache entry rather than kept in a shared field, so a probe
  // that is already obsolete by the time it resolves writes into its own
  // entry and can never overwrite a newer snapshot. Same shape as
  // `ghDiscoveryCache` below, and for the same reason.
  private gitDiscoveryCache?: {
    key: string;
    promise: Promise<DesktopGitDiscoverySnapshot>;
    result?: DesktopGitDiscoverySnapshot;
  };
  private peerApplicationsInFlight?: Promise<DesktopApplicationsSnapshot>;
  private applicationsDiscoveryPromise?: Promise<DesktopApplicationsSnapshot>;
  private applicationsDiscovery?: DesktopApplicationsSnapshot;
  // Icons for the discovered snapshot, added on the first projection read.
  // Every config write reads a projection, and resolving an icon reads the
  // bundle's Info.plist synchronously, so each discovery resolves them once.
  private applicationsWithIcons?: {
    source: DesktopApplicationsSnapshot;
    snapshot: Promise<DesktopApplicationsSnapshot>;
  };
  private codexProfiles: DesktopCodexAuthProfileDiscoverySnapshot;
  /** The last failed shared-history pass per Codex home, shown in Settings. */
  private readonly codexAuthOverlayErrors = new Map<string, string>();
  private managedCodexError?: string;
  private readonly codexDiscoveryCoordinator: Pick<
    CodexDiscoveryCoordinator,
    "discover" | "invalidate" | "resolve"
  > & Partial<Pick<CodexDiscoveryCoordinator, "peek">>;
  private ghDiscoveryCache?: {
    key: string;
    promise: ReturnType<typeof discoverGhCommands>;
    result?: Awaited<ReturnType<typeof discoverGhCommands>>;
  };
  private glabDiscoveryCache?: {
    key: string;
    promise: ReturnType<typeof discoverGlabCommands>;
    result?: Awaited<ReturnType<typeof discoverGlabCommands>>;
  };
  private rawHostSpawnEnv?: NodeJS.ProcessEnv;
  private rawHostSpawnEnvRevision = 0;
  private hostSpawnEnv?: NodeJS.ProcessEnv;
  /** Git runtime and proxy inputs the shared host env was last built from. */
  private hostSpawnEnvKey?: string;
  private hostSpawnEnvHydratedAt?: number;
  private hostSpawnEnvHydrationSucceeded = false;
  private hasHydratedHostSpawnEnv = false;
  private hostSpawnEnvHydrationPromise?: Promise<NodeJS.ProcessEnv>;
  private managedCodexRuntime?: ManagedCodexRuntime;
  /** The PwrAgent-installed OpenAI Codex, while discovery selects it. */
  private openAiCodexRuntime?: OpenAiCodexRuntime;
  private sessionCodexCommand?: ResolvedCodexCommandCandidate;
  private sessionCodexSelectionGeneration = 0;
  private sessionCodexRetention: Promise<void> = Promise.resolve();
  /** A Settings write changing the Codex executable, until its discovery ends. */
  private codexSelectionWrite?: Promise<void>;
  private rejectedStartupCachedCommand = false;
  private readonly managedCodexSelectionListeners = new Set<(
    change: ManagedCodexSelectionChange,
  ) => Promise<unknown> | unknown>();
  private managedCodexUpdateAbortController?: AbortController;
  private readonly codexRealPathCache = new Map<string, string>();
  private managedCodexRuntimeSwitchPending = false;
  private managedCodexRuntimeSwitchAttempt?: Promise<void>;
  private startupDiscoveryAttempted = false;
  private startupDiscoveryPromise?: Promise<void>;
  // The Codex leg of discovery, tracked apart from `startupDiscoveryPromise`
  // (which also bundles gh, git, and the desktop-application scan). Codex
  // callers must never wait on those, and the pending signal must not stay
  // set while only they are outstanding.
  private codexDiscoveryPromise?: Promise<void>;
  // Executable readiness can precede discovery completion: runtime owners
  // drain clients whose initialization is already waiting for this selection.
  private codexCommandSelectionPromise?: Promise<void>;
  private codexDiscoverySettled = false;

  constructor(private readonly options: DesktopSettingsServiceOptions) {
    this.env = options.env ?? process.env;
    this.argv = options.argv ?? process.argv;
    // The service's own profile belongs to the running process. `env` and
    // `argv` hold setting overrides and what child processes inherit;
    // reading the profile from them sent an env without PWRAGENT_HOME to
    // the operator's real ~/.pwragent.
    this.configPath =
      options.configPath ??
      resolveDesktopConfigPath();
    this.configStore = options.configStore ?? new DesktopConfigStore({
      configPath: this.configPath,
      appVersion: this.currentAppVersion() || undefined,
    });
    this.now = options.now ?? Date.now;
    this.startupCodexHome = options.codexHome ?? resolveCodexHomeForProfile(
      this.configStore.read("models").codex?.profile,
      { env: this.env },
    );
    this.codexProfiles = normalizeCodexProfilesSnapshot(
      discoverCodexAuthProfiles({
        configuredProfile: this.configStore.read("models").codex?.profile,
        env: this.env,
      }),
    );
    this.codexDiscoveryCoordinator =
      options.codexDiscoveryCoordinator
      ?? new CodexDiscoveryCoordinator({
        now: this.now,
        resolveEnv: async () => await this.resolveCodexSpawnEnvAsync(),
      });
  }

  async readTokenMiserUsage() {
    // Explicit usage requests query SQLite; ordinary settings reads do no accounting I/O.
    this.tokenMiserUsageStore ??= this.options.tokenMiserStore ?? createTokenMiserStorage(
      path.join(path.dirname(this.configPath), "state", "token-miser", "objects"),
      {},
    );
    try {
      await this.tokenMiserUsageStore.prune();
    } catch (error) {
      settingsLog.warn("Token Miser legacy usage import failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return await this.tokenMiserUsageStore.summarizeUsage();
  }

  async readSettingsProjection(): Promise<DesktopSettingsSnapshot> {
    const { config, error } = this.readConfig();
    const secretStorage = this.options.secretStore.describe();

    const telegramBotToken = await this.readSecretState(
      "telegramBotToken",
      TELEGRAM_BOT_TOKEN_ENV,
      secretStorage.available,
    );
    const discordBotToken = await this.readSecretState(
      "discordBotToken",
      DISCORD_BOT_TOKEN_ENV,
      secretStorage.available,
    );
    const mattermostBotToken = await this.readSecretState(
      "mattermostBotToken",
      MATTERMOST_BOT_TOKEN_ENV,
      secretStorage.available,
    );
    const mattermostHmacSecret = await this.readSecretState(
      "mattermostHmacSecret",
      MATTERMOST_CALLBACK_HMAC_SECRET_ENV,
      secretStorage.available,
    );
    const slackBotToken = await this.readSecretState(
      "slackBotToken",
      SLACK_BOT_TOKEN_ENV,
      secretStorage.available,
    );
    const slackAppToken = await this.readSecretState(
      "slackAppToken",
      SLACK_APP_TOKEN_ENV,
      secretStorage.available,
    );
    const slackSigningSecret = await this.readSecretState(
      "slackSigningSecret",
      SLACK_SIGNING_SECRET_ENV,
      secretStorage.available,
    );
    const feishuAppId = await this.readSecretState(
      "feishuAppId",
      FEISHU_APP_ID_ENV,
      secretStorage.available,
    );
    const feishuAppSecret = await this.readSecretState(
      "feishuAppSecret",
      FEISHU_APP_SECRET_ENV,
      secretStorage.available,
    );
    const feishuEncryptKey = await this.readSecretState(
      "feishuEncryptKey",
      FEISHU_ENCRYPT_KEY_ENV,
      secretStorage.available,
    );
    const feishuVerificationToken = await this.readSecretState(
      "feishuVerificationToken",
      FEISHU_VERIFICATION_TOKEN_ENV,
      secretStorage.available,
    );
    const lineChannelAccessToken = await this.readSecretState(
      "lineChannelAccessToken",
      LINE_CHANNEL_ACCESS_TOKEN_ENV,
      secretStorage.available,
    );
    const lineChannelSecret = await this.readSecretState(
      "lineChannelSecret",
      LINE_CHANNEL_SECRET_ENV,
      secretStorage.available,
    );
    const federationInstancePrivateKey = await this.readSecretState(
      "federationInstancePrivateKey",
      undefined,
      secretStorage.available,
    );
    const federationNoiseStaticPrivateKey = await this.readSecretState(
      "federationNoiseStaticPrivateKey",
      undefined,
      secretStorage.available,
    );
    const federationCloudflareClientCertificate = await this.readSecretState(
      "federationCloudflareClientCertificate",
      undefined,
      secretStorage.available,
    );
    const federationCloudflareClientPrivateKey = await this.readSecretState(
      "federationCloudflareClientPrivateKey",
      undefined,
      secretStorage.available,
    );
    const federationCloudflareAccessClientId = await this.readSecretState(
      "federationCloudflareAccessClientId",
      undefined,
      secretStorage.available,
    );
    const federationCloudflareAccessClientSecret = await this.readSecretState(
      "federationCloudflareAccessClientSecret",
      undefined,
      secretStorage.available,
    );
    const legacyDecisionLocalApiKey = await this.readSecretState(
      "decisionLocalApiKey",
      undefined,
      secretStorage.available,
    );
    const legacyTypesafeJevApiKey = await this.readSecretState(
      "typesafeJevApiKey",
      undefined,
      secretStorage.available,
    );
    const legacyOpenaiDecisionsApiKey = await this.readSecretState(
      "openaiDecisionsApiKey",
      OPENAI_DECISIONS_API_KEY_ENV,
      secretStorage.available,
    );
    const legacyAudioTranscriptionApiKey = await this.readSecretState(
      "openaiTranscriptionApiKey",
      undefined,
      secretStorage.available,
    );
    // No environment fallback: the bridge receives this key only from the store.
    const legacyMathosPlatformApiKey = await this.readSecretState(
      "mathosPlatformApiKey",
      undefined,
      secretStorage.available,
    );
    const codexModelProviderKeyIds = secretStorage.available && config.models?.codex?.providers?.length
      ? await this.readCodexModelProviderKeyIds()
      : new Set<string>();
    const configuredOutpostProxies = config.federation?.outpostModelProxies ?? [];
    const outpostProxyPlaceholderIds = secretStorage.available && configuredOutpostProxies.length > 0
      ? await this.readOutpostModelProxyPlaceholderIds()
      : new Set<string>();
    const outpostProxyPlaceholderError = configuredOutpostProxies.length > 0
      ? this.options.secretStore.getSecretAccessError?.("outpostModelProxyPlaceholders")
      : undefined;
    const apiKeysSnapshot = await this.buildApiKeysSnapshot(config, secretStorage.available, {
      audioTranscription: legacyAudioTranscriptionApiKey.configured && legacyAudioTranscriptionApiKey.source === "keychain",
      openaiDecisions: legacyOpenaiDecisionsApiKey.source === "keychain"
        || (legacyOpenaiDecisionsApiKey.source === "env" && await this.options.secretStore.hasSecret("openaiDecisionsApiKey").catch(() => false)),
      decisionJev: legacyTypesafeJevApiKey.configured && legacyTypesafeJevApiKey.source === "keychain",
      decisionLocal: legacyDecisionLocalApiKey.configured && legacyDecisionLocalApiKey.source === "keychain",
      researchMathos: legacyMathosPlatformApiKey.configured && legacyMathosPlatformApiKey.source === "keychain",
      codexModelProviderIds: [...codexModelProviderKeyIds],
    });
    const apiKeysById = new Map(apiKeysSnapshot.keys.map((k) => [k.id, k]));
    const hasBoundKey = (
      feature: ApiKeyFeatureId,
      keyId: string | undefined,
      endpointUrl?: string,
    ): boolean => {
      if (!keyId) return false;
      const entry = apiKeysById.get(keyId);
      return Boolean(entry?.secretStored && evaluateApiKeyEligibility(entry, feature, endpointUrl).eligible);
    };
    const effectiveSecretState = (
      legacy: DesktopSettingsSecretState,
      boundConfigured: boolean,
    ): DesktopSettingsSecretState => {
      if (legacy.source === "env") return legacy;
      if (boundConfigured) {
        return {
          configured: true,
          source: "keychain",
          writable: secretStorage.available,
        };
      }
      return legacy;
    };
    const decisionLocalApiKey = effectiveSecretState(
      legacyDecisionLocalApiKey,
      hasBoundKey(
        "decision_local",
        config.models?.decisionModels?.local?.apiKeyId,
        config.models?.decisionModels?.local?.endpoint ?? DECISION_LOCAL_DEFAULT_ENDPOINT,
      ),
    );
    const typesafeJevApiKey = effectiveSecretState(
      legacyTypesafeJevApiKey,
      hasBoundKey("decision_jev", config.models?.decisionModels?.jev?.apiKeyId),
    );
    const embeddingProjection = await this.readEmbeddingSettingsProjection(config);
    const openaiDecisionsApiKey = effectiveSecretState(
      legacyOpenaiDecisionsApiKey,
      hasBoundKey("openai_decisions", config.models?.openaiDecisions?.apiKeyId),
    );
    const audioTranscriptionApiKey = effectiveSecretState(
      legacyAudioTranscriptionApiKey,
      hasBoundKey("audio_transcription", config.models?.audioTranscriptionApiKeyId),
    );
    const mathosPlatformApiKey = effectiveSecretState(
      legacyMathosPlatformApiKey,
      hasBoundKey(
        "research_mathos",
        config.research?.mathos?.apiKeyId,
        config.research?.mathos?.origin ?? MATHOS_PLATFORM_DEFAULT_ORIGIN,
      ),
    );
    const managedCodexRuntime = this.managedCodexRuntime;
    const managedCodexError = this.managedCodexError;
    const codexDiscovery = this.readActiveCodexDiscovery(config);
    const codexProfiles = this.readCodexProfiles();
    const codexVersionAdvisory = await this.readCodexVersionAdvisory(
      codexDiscovery,
    );
    // Settle discovery that is ALREADY running before reading its result.
    // Never start it: this must not turn a projection read into a probe,
    // and a caller that arrives before startup discovery simply gets the
    // empty snapshot the `??` below supplies, as it always did.
    //
    // The forge `enabled` defaults are derived from these, so without the
    // await a read that lands mid-probe resolves both forges to "off" —
    // the Settings nav showed GitHub off on a machine with `gh` installed,
    // and an operator toggling during that window would have written an
    // explicit `false` against a default that was merely unsettled.
    await Promise.allSettled(
      [this.glabDiscoveryCache?.promise, this.ghDiscoveryCache?.promise]
        .filter((pending) => pending !== undefined),
    );
    const glabDiscovery = this.glabDiscoveryCache?.result ?? { candidates: [] };
    const ghDiscovery = this.ghDiscoveryCache?.result ?? { candidates: [] };
    const gitDiscovery = this.gitDiscoveryCache?.result ?? { candidates: [] };
    const managedGit = await this.readManagedGitSnapshot(config.applications?.git);
    // A projection is a surface read, so it carries icons; boot discovery
    // decodes none.
    const applications = this.applicationsDiscovery
      ? await this.readApplicationsWithIcons(this.applicationsDiscovery)
      : emptyApplicationsSnapshot();
    const messagingOverride = resolveRuntimeMessagingOverride({
      argv: this.argv,
      env: this.env,
    });
    const feishuTenantRegion = this.resolveFeishuTenantRegion(
      config.messaging?.feishu?.tenantRegion,
    );
    const slackAuthorizedWorkspaces = this.resolveList(
      config.messaging?.slack?.authorizedWorkspaces,
      SLACK_AUTHORIZED_WORKSPACES_ENV,
    );
    const slackAuthorizedChannels = this.resolveConfigList(
      config.messaging?.slack?.authorizedChannels,
    );
    const slackTeamAuthorizationMode = this.resolveSlackTeamAuthorizationMode(
      config.messaging?.slack?.teamAuthorizationMode,
    );
    const slackChannelAuthorizationMode = this.resolveSlackChannelAuthorizationMode(
      config.messaging?.slack?.channelAuthorizationMode,
    );
    const slackDmAccessMode = this.resolveSlackDmAccessMode(
      config.messaging?.slack?.dmAccessMode,
    );
    const slackGroupDmAccessMode = this.resolveSlackGroupDmAccessMode(
      config.messaging?.slack?.groupDmAccessMode,
    );
    const slackChannelUserAccessMode = this.resolveSlackChannelUserAccessMode(
      config.messaging?.slack?.channelUserAccessMode,
    );
    const tokenMiserActivation = await this.readTokenMiserActivation();

    return {
      fetchedAt: this.now(),
      configPath: this.configPath,
      configError: error,
      apiKeys: apiKeysSnapshot,
      runtime: {
        tokenMiser: {
          boundedCommandsSupported: process.platform !== "win32",
          ...(tokenMiserActivation ? { activation: tokenMiserActivation } : {}),
          ...(managedCodexRuntime
            ? {
                managedCodex: {
                  state: this.managedCodexRuntimeSwitchPending
                    ? "pending-switch" as const
                    : "ready" as const,
                  version: managedCodexRuntime.metadata.version,
                  checkedAt: managedCodexRuntime.metadata.checkedAt,
                  ...managedCodexTrackTags(managedCodexRuntime),
                },
              }
            : managedCodexError
              ? {
                  managedCodex: {
                    state: "unavailable" as const,
                    reason: managedCodexError,
                  },
                }
              : {}),
        },
        tokenMiserDiagnosticsDirectory: path.join(
          this.tokenMiserStateDir(),
          TOKEN_MISER_DIAGNOSTICS_DIRNAME,
        ),
        messaging: {
          disabled: messagingOverride.disabled,
          overrideActive: messagingOverride.disabled,
          ...(messagingOverride.disabled
            ? { disabledReasonKind: "explicit_override" as const }
            : {}),
          ...(messagingOverride.reason
            ? { disabledReason: messagingOverride.reason }
            : {}),
        },
      },
      secretStorage,
      general: {
        confirmQuitWithInProgressThreads: this.resolveConfigBoolean(
          config.general?.confirmQuitWithInProgressThreads,
          true,
        ),
        ...this.resolveThreadSwitches(config.general),
        // Default on: agents then run the same toolchain the setup script
        // selected. The variables are filtered for secrets when captured.
        passSetupVariablesToAgents: this.resolveConfigBoolean(
          config.general?.passSetupVariablesToAgents,
          true,
        ),
        // Default off for both: an SVG's scripts are untrusted code, so the
        // lightbox shows the static preview and asks before running them
        // until the operator says otherwise.
        interactiveSvgSkipNotice: this.resolveConfigBoolean(
          config.general?.interactiveSvgSkipNotice,
          false,
        ),
        interactiveSvgAutoOpen: this.resolveConfigBoolean(
          config.general?.interactiveSvgAutoOpen,
          false,
        ),
        // Default off for the same reason. The page has no network access
        // either way; this only decides whether its scripts start on open.
        htmlPreviewRunScripts: this.resolveConfigBoolean(
          config.general?.htmlPreviewRunScripts,
          false,
        ),
        markdown: {
          incrementalRendering: this.resolveConfigBoolean(
            config.general?.markdown?.incrementalRendering,
            DESKTOP_MARKDOWN_RENDERING_DEFAULTS.incrementalRendering,
          ),
          mathRendering: this.resolveConfigBoolean(
            config.general?.markdown?.mathRendering,
            DESKTOP_MARKDOWN_RENDERING_DEFAULTS.mathRendering,
          ),
        },
        // Default on: the gateway only does work for connections the
        // operator explicitly added and authorized, so an empty registry
        // costs nothing. The switch exists to revoke thread access
        // profile-wide without discarding credentials.
        mcpGatewayEnabled: this.resolveConfigBoolean(
          config.general?.mcpGatewayEnabled,
          true,
        ),
        pdfAnalysisEnabled: this.resolveConfigBoolean(
          config.general?.pdfAnalysisEnabled,
          true,
        ),
        turnRecovery: {
          rateLimitAutoContinue: this.resolveConfigBoolean(
            config.general?.turnRecovery?.rateLimitAutoContinue,
            DEFAULT_RATE_LIMIT_AUTO_CONTINUE,
          ),
          transientErrorAutoRetry: this.resolveConfigBoolean(
            config.general?.turnRecovery?.transientErrorAutoRetry,
            DEFAULT_TRANSIENT_ERROR_AUTO_RETRY,
          ),
        },
        developerMode: this.resolveConfigBoolean(
          config.general?.developerMode,
          this.defaultDeveloperMode(),
        ),
        hotCpuProfilingEnabled: this.resolveConfigBoolean(
          config.general?.hotCpuProfilingEnabled,
          false,
        ),
        hotCpuProfilingStartDelayMs: this.resolveHotCpuProfileStartDelayMs(
          config.general?.hotCpuProfilingStartDelayMs,
        ),
        hotCpuProfilingCaptureRules: this.resolveHotCpuProfilingCaptureRules(config.general),
        hotCpuProfilingTriggerMode: this.resolveHotCpuProfileTriggerMode(
          config.general?.hotCpuProfilingCaptureRules
            ? primaryHotCpuRule(config.general.hotCpuProfilingCaptureRules)
            : config.general?.hotCpuProfilingTriggerMode,
        ),
        hotCpuProfilingSlowburnThresholdPercent: this.resolveHotCpuSlowburnThresholdPercent(
          config.general?.hotCpuProfilingSlowburnThresholdPercent,
          config.general?.hotCpuProfilingCaptureRules?.slowburn.thresholdPercent,
        ),
        hotCpuProfilingCaptureChromiumTrace: this.resolveConfigBoolean(
          config.general?.hotCpuProfilingCaptureChromiumTrace,
          false,
        ),
        hotCpuProfilingCaptureHeapSnapshot: this.resolveConfigBoolean(
          config.general?.hotCpuProfilingCaptureHeapSnapshot,
          false,
        ),
        hotCpuProfilingHeapSnapshotLimit: this.resolveHotCpuHeapSnapshotLimit(
          config.general?.hotCpuProfilingHeapSnapshotLimit,
        ),
        notificationsEnabled: this.resolveConfigBoolean(
          config.general?.notificationsEnabled,
          false,
        ),
        toolOutputAlerts: {
          outputCapHitsEnabled: this.resolveConfigBoolean(
            config.general?.toolOutputAlerts?.outputCapHitsEnabled,
            DESKTOP_TOOL_OUTPUT_ALERT_POLICY_DEFAULT.outputCapHitsEnabled,
          ),
          repeatedLargeOutputsEnabled: this.resolveConfigBoolean(
            config.general?.toolOutputAlerts?.repeatedLargeOutputsEnabled,
            DESKTOP_TOOL_OUTPUT_ALERT_POLICY_DEFAULT.repeatedLargeOutputsEnabled,
          ),
          repeatedLargeOutputMinimumCalls: this.resolveBoundedConfigInteger(
            config.general?.toolOutputAlerts?.repeatedLargeOutputMinimumCalls,
            DESKTOP_TOOL_OUTPUT_ALERT_POLICY_DEFAULT.repeatedLargeOutputMinimumCalls,
            MIN_REPEATED_LARGE_OUTPUT_CALLS,
            MAX_REPEATED_LARGE_OUTPUT_CALLS,
          ),
          repeatedLargeOutputMinimumPercent: this.resolveBoundedConfigInteger(
            config.general?.toolOutputAlerts?.repeatedLargeOutputMinimumPercent,
            DESKTOP_TOOL_OUTPUT_ALERT_POLICY_DEFAULT.repeatedLargeOutputMinimumPercent,
            MIN_REPEATED_LARGE_OUTPUT_PERCENT,
            MAX_REPEATED_LARGE_OUTPUT_PERCENT,
          ),
          monitorJobSuggestionsEnabled: this.resolveConfigBoolean(
            config.general?.toolOutputAlerts?.monitorJobSuggestionsEnabled,
            true,
          ),
          repeatedQueuedChecksEnabled: this.resolveConfigBoolean(
            config.general?.toolOutputAlerts?.repeatedQueuedChecksEnabled,
            DESKTOP_TOOL_OUTPUT_ALERT_POLICY_DEFAULT.repeatedQueuedChecksEnabled,
          ),
        },
        spendAlerts: {
          activeTurnSpendEnabled: this.resolveConfigBoolean(
            config.general?.spendAlerts?.activeTurnSpendEnabled,
            DESKTOP_SPEND_ALERT_POLICY_DEFAULT.activeTurnSpendEnabled,
          ),
          activeTurnSpendThresholdUsd: this.resolveBoundedConfigAmount(
            config.general?.spendAlerts?.activeTurnSpendThresholdUsd,
            DESKTOP_SPEND_ALERT_POLICY_DEFAULT.activeTurnSpendThresholdUsd,
            MIN_SPEND_ALERT_THRESHOLD_USD,
            MAX_SPEND_ALERT_THRESHOLD_USD,
          ),
          threadSpendEnabled: this.resolveConfigBoolean(
            config.general?.spendAlerts?.threadSpendEnabled,
            DESKTOP_SPEND_ALERT_POLICY_DEFAULT.threadSpendEnabled,
          ),
          threadSpendThresholdUsd: this.resolveBoundedConfigAmount(
            config.general?.spendAlerts?.threadSpendThresholdUsd,
            DESKTOP_SPEND_ALERT_POLICY_DEFAULT.threadSpendThresholdUsd,
            MIN_SPEND_ALERT_THRESHOLD_USD,
            MAX_SPEND_ALERT_THRESHOLD_USD,
          ),
        },
        agentNotifications: this.resolveAgentNotificationSettings(
          config.general?.agentNotifications,
        ),
        appearance: {
          theme: this.resolveAppearanceTheme(
            config.general?.appearance?.theme,
          ),
          darkTheme: this.resolveDarkTheme(
            config.general?.appearance?.darkTheme,
          ),
          lightTheme: this.resolveLightTheme(
            config.general?.appearance?.lightTheme,
          ),
          themedDockIcon: this.resolveConfigBoolean(
            config.general?.appearance?.themedDockIcon,
            true,
          ),
          terminalMinimumContrast: this.resolveConfigBoolean(
            config.general?.appearance?.terminalMinimumContrast,
            false,
          ),
          calmMotion: this.resolveConfigBoolean(
            config.general?.appearance?.calmMotion,
            false,
          ),
          density: this.resolveAppearanceDensity(
            config.general?.appearance?.density,
          ),
          sidebarTextSize: this.resolveTextSize(
            config.general?.appearance?.sidebarTextSize,
          ),
          transcriptTextSize: this.resolveTextSize(
            config.general?.appearance?.transcriptTextSize,
          ),
          contextMoon: this.resolveContextMoonStyle(
            config.general?.appearance?.contextMoon,
          ),
          terminalDock: this.resolveTerminalDock(
            config.general?.appearance?.terminalDock,
          ),
          fonts: this.resolveAppearanceFonts(
            config.general?.appearance?.fonts,
          ),
        },
        codexProfileModel: this.resolveCodexProfileModel(
          config.general?.codexProfileModel,
        ),
        messagingAcknowledgment: {
          value: config.general?.messagingAcknowledgment ?? null,
          source:
            config.general?.messagingAcknowledgment === undefined
              ? "default"
              : "config",
        },
      },
      onboarding: this.resolveOnboarding(config.onboarding),
      research: {
        source: resolveResearchHarnessSource(config.research),
        ...(config.research?.harness ? { harness: config.research.harness } : {}),
        ...(config.research?.mathos ? { mathos: config.research.mathos } : {}),
        ...(config.research?.harness?.apiKeyEnv
          ? { modelKeyEnvSet: Boolean(readEnvString(this.env, config.research.harness.apiKeyEnv)) }
          : {}),
        platformApiKey: mathosPlatformApiKey,
      },
      experimental: {
        chatReplyComposer: this.resolveComposer(
          config.experimental?.chatReplyComposer,
        ),
        fullAccessRiskWarningDismissed: this.resolveConfigBoolean(
          config.experimental?.fullAccessRiskWarningDismissed,
          false,
        ),
        threadPricingSummary: this.resolveConfigBoolean(
          config.experimental?.threadPricingSummary,
          true,
        ),
        threadPricingDisplayUsd: this.resolveConfigBoolean(
          config.experimental?.threadPricingDisplayUsd,
          true,
        ),
        threadPricingDisplayCodexCredits: this.resolveConfigBoolean(
          config.experimental?.threadPricingDisplayCodexCredits,
          false,
        ),
        tokenMiserBoundedCommands: this.resolveConfigBoolean(config.experimental?.tokenMiserBoundedCommands, false),
        tokenMiserGate: {
          value: config.experimental?.tokenMiserGate ?? "none",
          source: config.experimental?.tokenMiserGate === undefined ? "default" : "config",
        },
        tokenMiserSummarizer: {
          value: config.experimental?.tokenMiserSummarizer ?? "off",
          source: config.experimental?.tokenMiserSummarizer === undefined ? "default" : "config",
        },
        tokenMiserBoundedHelper: {
          value: config.experimental?.tokenMiserBoundedHelper ?? "deterministic",
          source: config.experimental?.tokenMiserBoundedHelper === undefined ? "default" : "config",
        },
        tokenMiserEnabled: this.resolveConfigBoolean(
          config.experimental?.tokenMiserEnabled,
          false,
        ),
        tokenMiserFocusedSummariesEnabled: this.resolveConfigBoolean(
          config.experimental?.tokenMiserFocusedSummariesEnabled,
          false,
        ),
        tokenMiserDiagnosticsEnabled: this.resolveConfigBoolean(
          config.experimental?.tokenMiserDiagnosticsEnabled,
          false,
        ),
        tokenMiserPollingReviewsEnabled: this.resolveConfigBoolean(
          config.experimental?.tokenMiserPollingReviewsEnabled,
          false,
        ),
        tokenMiserDefaultEnabled: this.resolveConfigBoolean(
          config.experimental?.tokenMiserDefaultEnabled,
          true,
        ),
        codexAgentToolsMcp: this.resolveConfigBoolean(
          config.experimental?.codexAgentToolsMcp,
          false,
        ),
        codexAgentToolsNativeIpc: {
          ...this.resolveConfigBoolean(config.experimental?.codexAgentToolsNativeIpc, false),
          supported: codexAgentToolsNativeIpcSupported(),
          ...(this.pinnedCodexAgentToolsNativeIpc === undefined
            ? {}
            : { active: this.pinnedCodexAgentToolsNativeIpc }),
        },
        researchEnabled: this.resolveConfigBoolean(
          config.experimental?.researchEnabled,
          false,
        ),
        fileOutlineEnabled: this.resolveConfigBoolean(config.experimental?.fileOutlineEnabled, false),
        codexDefaultModeRequestUserInput: this.resolveConfigBoolean(
          config.experimental?.codexDefaultModeRequestUserInput,
          false,
        ),
        codexSkillQuestionsWarningDismissed: this.resolveConfigBoolean(
          config.experimental?.codexSkillQuestionsWarningDismissed,
          false,
        ),
        codexConfigWarningsDismissed: {
          value: config.experimental?.codexConfigWarningsDismissed ?? [],
          source: config.experimental?.codexConfigWarningsDismissed === undefined
            ? "default"
            : "config",
        },
        managedReview: this.resolveConfigBoolean(
          config.experimental?.managedReview,
          false,
        ),
      },
      imageUploads: {
        pastedImageMaxPatches: this.resolvePastedImageMaxPatches(
          config.imageUploads?.pastedImageMaxPatches,
        ),
      },
      updates: this.resolveUpdateSelection(config.updates),
      integratedTerminal: {
        windowsShell: this.resolveIntegratedTerminalWindowsShellValue(
          config.integratedTerminal?.windowsShell,
        ),
      },
      network: await this.readNetworkSettingsSnapshot(config, secretStorage.available),
      observability: this.resolveObservabilitySettings(config.observability),
      factory: {
        requireExactHeadReview: this.resolveConfigBoolean(config.factory?.requireExactHeadReview, false),
      },
      ui: {
        sidebarHidden: this.resolveConfigBoolean(
          config.ui?.sidebarHidden,
          DESKTOP_UI_LAYOUT_DEFAULTS.sidebarHidden,
        ),
        // Default the context rail to pinned-open so first-run users discover
        // it exists. An explicit unpin persists `false` (see the inverted
        // sentinel in desktopSettingsPatchToEdits); absence means "never set".
        // The constant is shared with the pre-React layout bootstrap, which
        // has to reach the same answer before this snapshot exists.
        contextRailPinned: this.resolveConfigBoolean(
          config.ui?.contextRailPinned,
          DESKTOP_UI_LAYOUT_DEFAULTS.contextRailPinned,
        ),
        projectIndexHidden: this.resolveConfigBoolean(
          config.ui?.projectIndexHidden,
          DESKTOP_UI_LAYOUT_DEFAULTS.projectIndexHidden,
        ),
        projectIndexWidth: {
          value: config.ui?.projectIndexWidth
            ?? DESKTOP_UI_LAYOUT_DEFAULTS.projectIndexWidth,
          source: config.ui?.projectIndexWidth === undefined ? "default" : "config",
        },
        activeContextTab: {
          value: config.ui?.activeContextTab ?? "info",
          source: config.ui?.activeContextTab === undefined ? "default" : "config",
        },
        editedFilesDock: {
          value: config.ui?.editedFilesDock ?? "above",
          source: config.ui?.editedFilesDock === undefined ? "default" : "config",
        },
        actionRunsDock: {
          value: config.ui?.actionRunsDock ?? "above",
          source: config.ui?.actionRunsDock === undefined ? "default" : "config",
        },
        launchpadConnectionsDock: {
          value: config.ui?.launchpadConnectionsDock ?? "launchpad",
          source: config.ui?.launchpadConnectionsDock === undefined ? "default" : "config",
        },
        threadPortsDock: {
          value: config.ui?.threadPortsDock ?? "header",
          source: config.ui?.threadPortsDock === undefined ? "default" : "config",
        },
      },
      federation: {
        ...this.resolveFederationSettings(config.federation),
        instancePrivateKey: federationInstancePrivateKey,
        noiseStaticPrivateKey: federationNoiseStaticPrivateKey,
        cloudflareClientCertificate: federationCloudflareClientCertificate,
        cloudflareClientPrivateKey: federationCloudflareClientPrivateKey,
        cloudflareAccessClientId: federationCloudflareAccessClientId,
        cloudflareAccessClientSecret: federationCloudflareAccessClientSecret,
        ...(configuredOutpostProxies.length > 0
          ? {
              outpostModelProxies: configuredOutpostProxies.map((proxy): DesktopOutpostModelProxySnapshotEntry => {
                const linked = config.models?.codex?.providers?.find((provider) => provider.id === proxy.codexProviderId);
                const keyId = linked?.apiKeyId ?? proxy.apiKeyId;
                const boundKey = keyId ? apiKeysById.get(keyId) : undefined;
                const eligibleKey = boundKey
                  ? evaluateApiKeyEligibility(boundKey, "outpost_model_proxy", linked?.baseUrl ?? proxy.upstreamUrl).eligible
                    && (!linked || evaluateApiKeyEligibility(boundKey, "codex_model_provider", linked.baseUrl).eligible)
                  : false;
                const hasApiKey = Boolean(boundKey?.secretStored && eligibleKey)
                  || Boolean(linked && !keyId && codexModelProviderKeyIds.has(linked.id));
                const apiKeyError = boundKey?.secretError
                  ?? (!secretStorage.available && proxy.apiKeyId
                    ? secretStorage.unavailableReason ?? "Secret storage is unavailable."
                    : undefined);
                return {
                  ...proxy,
                  hasPlaceholder: Boolean(proxy.allOutposts) || outpostProxyPlaceholderIds.has(proxy.id)
                    || outpostProxyPlaceholderIds.has(outpostProxyGrantId(proxy.id, proxy.authorizedPeerId)),
                  ...(outpostProxyPlaceholderError ? { placeholderError: outpostProxyPlaceholderError } : {}),
                  hasApiKey,
                  ...(apiKeyError ? { apiKeyError } : {}),
                };
              }),
            }
          : {}),
      },
      messaging: {
        enabled: this.resolveConfigBoolean(config.messaging?.enabled, true),
        allowFullAccessEscalation: this.resolveConfigBoolean(
          config.messaging?.allowFullAccessEscalation,
          true,
        ),
        allowFullAccessThreadResume: this.resolveConfigBoolean(
          config.messaging?.allowFullAccessThreadResume,
          true,
        ),
        fullAccessWarning: this.resolveConfigFullAccessWarningPolicy(
          config.messaging?.fullAccessWarning,
        ),
        inputDebounceMs: this.resolveClampedNumber(
          config.messaging?.inputDebounceMs,
          DEFAULT_MESSAGING_INPUT_DEBOUNCE_MS,
          MESSAGING_INPUT_DEBOUNCE_MS_ENV,
          MAX_MESSAGING_INPUT_DEBOUNCE_MS,
        ),
        toolUpdateMode: this.resolveToolUpdateMode(
          config.messaging?.toolUpdateMode,
        ),
        managerToolUpdateMode: this.resolveToolUpdateMode(
          config.messaging?.managerToolUpdateMode,
          "show_none",
        ),
        showStreamingOption: this.resolveConfigBoolean(
          config.messaging?.showStreamingOption,
          false,
        ),
        attachments: {
          imageProfile: this.resolveMessagingImageProfile(
            config.messaging?.attachments?.imageProfile,
          ),
          pdfProfile: this.resolveMessagingPdfProfile(
            config.messaging?.attachments?.pdfProfile,
          ),
          maxAttachmentBytes: this.resolveNumber(
            config.messaging?.attachments?.maxAttachmentBytes,
            10 * 1024 * 1024,
            MESSAGING_ATTACHMENT_MAX_BYTES_ENV,
          ),
          maxAttachmentCount: this.resolveNumber(
            config.messaging?.attachments?.maxAttachmentCount,
            4,
            MESSAGING_ATTACHMENT_MAX_COUNT_ENV,
          ),
        },
        telegram: {
          enabled: this.resolveBoolean(
            config.messaging?.telegram?.enabled,
            false,
            TELEGRAM_ENABLED_ENV,
          ),
          responseMode: this.resolveConfigMessagingResponseMode(
            config.messaging?.telegram?.responseMode,
            "every_message",
          ),
          streamingResponses: this.resolveBoolean(
            config.messaging?.telegram?.streamingResponses,
            false,
            TELEGRAM_STREAMING_RESPONSES_ENV,
          ),
          botToken: telegramBotToken,
          authorizedUserIds: this.resolveList(
            config.messaging?.telegram?.authorizedUserIds,
            TELEGRAM_AUTHORIZED_USER_IDS_ENV,
          ),
          authorizedSupergroups: this.resolveList(
            config.messaging?.telegram?.authorizedSupergroups,
            TELEGRAM_AUTHORIZED_SUPERGROUPS_ENV,
          ),
        },
        discord: {
          enabled: this.resolveBoolean(
            config.messaging?.discord?.enabled,
            false,
            DISCORD_ENABLED_ENV,
          ),
          responseMode: this.resolveConfigMessagingResponseMode(
            config.messaging?.discord?.responseMode,
            "every_message",
          ),
          responseModeOverrides: this.resolveConfigList(
            config.messaging?.discord?.responseModeOverrides,
          ),
          streamingResponses: this.resolveBoolean(
            config.messaging?.discord?.streamingResponses,
            false,
            DISCORD_STREAMING_RESPONSES_ENV,
          ),
          botToken: discordBotToken,
          applicationId: this.resolveString(
            config.messaging?.discord?.applicationId,
            DISCORD_APPLICATION_ID_ENV,
          ),
          authorizedUserIds: this.resolveList(
            config.messaging?.discord?.authorizedUserIds,
            DISCORD_AUTHORIZED_USER_IDS_ENV,
          ),
          authorizedGuilds: this.resolveList(
            config.messaging?.discord?.authorizedGuilds,
            DISCORD_AUTHORIZED_GUILDS_ENV,
          ),
        },
        mattermost: {
          enabled: this.resolveBoolean(
            config.messaging?.mattermost?.enabled,
            false,
            MATTERMOST_ENABLED_ENV,
          ),
          streamingResponses: this.resolveBoolean(
            config.messaging?.mattermost?.streamingResponses,
            false,
            MATTERMOST_STREAMING_RESPONSES_ENV,
          ),
          botToken: mattermostBotToken,
          hmacSecret: mattermostHmacSecret,
          serverUrl: this.resolveString(
            config.messaging?.mattermost?.serverUrl,
            MATTERMOST_SERVER_URL_ENV,
          ),
          callbackBaseUrl: this.resolveString(
            config.messaging?.mattermost?.callbackBaseUrl,
            MATTERMOST_CALLBACK_BASE_URL_ENV,
          ),
          slashCommandPrefix: this.resolveStringWithDefault(
            config.messaging?.mattermost?.slashCommandPrefix,
            "pwragent_",
            MATTERMOST_SLASH_COMMAND_PREFIX_ENV,
          ),
          registerSlashCommands: this.resolveBoolean(
            config.messaging?.mattermost?.registerSlashCommands,
            false,
            MATTERMOST_REGISTER_SLASH_COMMANDS_ENV,
          ),
          authorizedUserIds: this.resolveList(
            config.messaging?.mattermost?.authorizedUserIds,
            MATTERMOST_AUTHORIZED_USER_IDS_ENV,
          ),
          authorizedTeams: this.resolveList(
            config.messaging?.mattermost?.authorizedTeams,
            MATTERMOST_AUTHORIZED_TEAMS_ENV,
          ),
          authorizedConversations: this.resolveList(
            config.messaging?.mattermost?.authorizedConversations,
            MATTERMOST_AUTHORIZED_CONVERSATIONS_ENV,
          ),
        },
        slack: {
          enabled: this.resolveBoolean(
            config.messaging?.slack?.enabled,
            false,
            SLACK_ENABLED_ENV,
          ),
          liveWorkingCards: this.resolveConfigBoolean(
            config.messaging?.slack?.liveWorkingCards,
            false,
          ),
          responseMode: this.resolveConfigMessagingResponseMode(
            config.messaging?.slack?.responseMode,
            "mention_only",
          ),
          streamingResponses: this.resolveBoolean(
            config.messaging?.slack?.streamingResponses,
            false,
            SLACK_STREAMING_RESPONSES_ENV,
          ),
          botToken: slackBotToken,
          appToken: slackAppToken,
          signingSecret: slackSigningSecret,
          appName: slackAppNameSetting(
            config.messaging?.slack?.appName,
            this.env,
          ),
          workspaceUrl: this.resolveString(
            config.messaging?.slack?.workspaceUrl,
            SLACK_WORKSPACE_URL_ENV,
          ),
          inboundMode: this.resolveSlackInboundMode(
            config.messaging?.slack?.inboundMode,
          ),
          teamAuthorizationMode: slackTeamAuthorizationMode,
          channelAuthorizationMode: slackChannelAuthorizationMode,
          dmAccessMode: slackDmAccessMode,
          groupDmAccessMode: slackGroupDmAccessMode,
          channelUserAccessMode: slackChannelUserAccessMode,
          slashCommandPrefix: this.resolveStringWithDefault(
            config.messaging?.slack?.slashCommandPrefix,
            "pwragent_",
            SLACK_SLASH_COMMAND_PREFIX_ENV,
          ),
          registerSlashCommands: this.resolveBoolean(
            config.messaging?.slack?.registerSlashCommands,
            false,
            SLACK_REGISTER_SLASH_COMMANDS_ENV,
          ),
          authorizedUserIds: this.resolveList(
            config.messaging?.slack?.authorizedUserIds,
            SLACK_AUTHORIZED_USER_IDS_ENV,
          ),
          authorizedWorkspaces: slackAuthorizedWorkspaces,
          authorizedChannels: slackAuthorizedChannels,
        },
        feishu: {
          enabled: this.resolveBoolean(
            config.messaging?.feishu?.enabled,
            false,
            FEISHU_ENABLED_ENV,
          ),
          streamingResponses: this.resolveBoolean(
            config.messaging?.feishu?.streamingResponses,
            false,
            FEISHU_STREAMING_RESPONSES_ENV,
          ),
          appId: feishuAppId,
          appSecret: feishuAppSecret,
          encryptKey: feishuEncryptKey,
          verificationToken: feishuVerificationToken,
          inboundMode: this.resolveFeishuInboundMode(
            config.messaging?.feishu?.inboundMode,
          ),
          tenantRegion: feishuTenantRegion,
          tenantUrl: this.resolveFeishuTenantUrl(
            config.messaging?.feishu?.tenantUrl,
            feishuTenantRegion.value,
          ),
          callbackBaseUrl: this.resolveFeishuCallbackBaseUrl(
            config.messaging?.feishu?.callbackBaseUrl,
            FEISHU_CALLBACK_BASE_URL_ENV,
          ),
          slashCommandPrefix: this.resolveStringWithDefault(
            config.messaging?.feishu?.slashCommandPrefix,
            "pwragent_",
            FEISHU_SLASH_COMMAND_PREFIX_ENV,
          ),
          registerSlashCommands: this.resolveBoolean(
            config.messaging?.feishu?.registerSlashCommands,
            false,
            FEISHU_REGISTER_SLASH_COMMANDS_ENV,
          ),
          authorizedUserIds: this.resolveList(
            config.messaging?.feishu?.authorizedUserIds,
            FEISHU_AUTHORIZED_USER_IDS_ENV,
          ),
          authorizedChats: this.resolveList(
            config.messaging?.feishu?.authorizedChats,
            FEISHU_AUTHORIZED_CHATS_ENV,
          ),
          authorizedTenants: this.resolveList(
            config.messaging?.feishu?.authorizedTenants,
            FEISHU_AUTHORIZED_TENANTS_ENV,
          ),
        },
        line: {
          enabled: this.resolveBoolean(
            config.messaging?.line?.enabled,
            false,
            LINE_ENABLED_ENV,
          ),
          streamingResponses: this.resolveBoolean(
            config.messaging?.line?.streamingResponses,
            false,
            LINE_STREAMING_RESPONSES_ENV,
          ),
          channelAccessToken: lineChannelAccessToken,
          channelSecret: lineChannelSecret,
          webhookUrl: this.resolveString(
            config.messaging?.line?.webhookUrl,
            LINE_WEBHOOK_URL_ENV,
          ),
          callbackBaseUrl: this.resolveStringWithDefault(
            config.messaging?.line?.callbackBaseUrl,
            "http://127.0.0.1:47822",
            LINE_CALLBACK_BASE_URL_ENV,
          ),
          botUserId: this.resolveString(
            config.messaging?.line?.botUserId,
            LINE_BOT_USER_ID_ENV,
          ),
          authorizedUserIds: this.resolveList(
            config.messaging?.line?.authorizedUserIds,
            LINE_AUTHORIZED_USER_IDS_ENV,
          ),
          authorizedGroups: this.resolveList(
            config.messaging?.line?.authorizedGroups,
            LINE_AUTHORIZED_GROUPS_ENV,
          ),
          authorizedRooms: this.resolveList(
            config.messaging?.line?.authorizedRooms,
            LINE_AUTHORIZED_ROOMS_ENV,
          ),
        },
      },
      models: {
        usageAccountGroups: config.models?.usageAccountGroups ?? {},
        usageAccountNames: config.models?.usageAccountNames ?? {},
        providerDefaults: config.models?.providerDefaults ?? {},
        providerThreadMigrations:
          config.models?.providerThreadMigrations ?? {},
        helperModels: config.models?.helperModels ?? { helpers: {} },
        taskMonitorModels: config.models?.taskMonitorModels ?? {},
        autoCompaction: config.models?.autoCompaction ?? [],
        providerAutomationDefault: {
          value: normalizeProviderAutomationGlobalDefault(
            config.models?.providerAutomationDefault,
          ),
          source:
            config.models?.providerAutomationDefault === undefined
              ? "default"
              : "config",
        },
        providerAutomationPolicies: normalizeProviderAutomationPolicies(
          config.models?.providerAutomationPolicies,
        ),
        providerAutomationStatus: this.buildProviderAutomationStatuses(
          config.models?.providerAutomationPolicies,
          config.models?.providerAutomationDefault,
        ),
        ...embeddingProjection,
        decisionModels: config.models?.decisionModels ?? {},
        decisionSecrets: { localApiKey: decisionLocalApiKey, jevApiKey: typesafeJevApiKey },
        openaiDecisions: {
          ...(config.models?.openaiDecisions ?? {}),
          apiKey: openaiDecisionsApiKey,
        },
        audioTranscriptionEnabled: this.resolveConfigBoolean(
          config.models?.audioTranscriptionEnabled,
          true,
        ),
        audioTranscriptionProvider: {
          value: (config.models?.audioTranscriptionProvider ?? "auto") as DesktopAudioTranscriptionProvider,
          source: config.models?.audioTranscriptionProvider === undefined ? "default" : "config",
        },
        ...(this.options.readAppleSpeechStatus
          ? { audioTranscriptionAppleStatus: this.options.readAppleSpeechStatus() }
          : {}),
        audioTranscriptionApiKey,
        ...(config.models?.audioTranscriptionApiKeyId
          ? { audioTranscriptionApiKeyId: config.models.audioTranscriptionApiKeyId }
          : {}),
        claudeContextWindow: {
          value: config.models?.claude?.contextWindow ?? "1m",
          source: config.models?.claude?.contextWindow === undefined ? "default" : "config",
        },
        ...(config.models?.providerEnvOverlays ? { providerEnvOverlays: config.models.providerEnvOverlays } : {}),
        codex: {
          path: this.resolveString(config.models?.codex?.path, CODEX_COMMAND_ENV),
          profile: this.resolveConfigString(config.models?.codex?.profile),
          localModelIds: {
            value: config.models?.codex?.localModelIds ?? [],
            source: config.models?.codex?.localModelIds === undefined ? "default" : "config",
          },
          configOverrides: {
            value: config.models?.codex?.configOverrides ?? [],
            source: config.models?.codex?.configOverrides === undefined ? "default" : "config",
          },
          skillProfiles: config.models?.codex?.skillProfiles ?? [],
          providers: (config.models?.codex?.providers ?? []).map((provider) => ({
            ...provider,
            hasApiKey: codexModelProviderKeyIds.has(provider.id)
              || hasBoundKey("codex_model_provider", provider.apiKeyId, provider.baseUrl),
          })),
          allowFast: this.resolveConfigBoolean(
            config.models?.codex?.allowFast,
            true,
          ),
          managedBuilds: this.resolveConfigBoolean(
            config.models?.codex?.managedBuilds,
            false,
          ),
          managedBuildChannel: {
            value: config.models?.codex?.managedBuildChannel
              ?? MANAGED_CODEX_BUILD_CHANNEL_DEFAULT,
            source: config.models?.codex?.managedBuildChannel === undefined
              ? "default"
              : "config",
          },
          ...(this.options.ensureManagedCodexRuntime
            && this.resolveTokenMiserEnabled()
            ? { managedBuildsRequiredBy: "token-miser" as const }
            : {}),
          ...(codexVersionAdvisory ? { versionAdvisory: codexVersionAdvisory } : {}),
          discovery: codexDiscovery,
          profiles: codexProfiles,
          authOverlay: this.resolveConfigBoolean(config.models?.codex?.authOverlay, false),
          // Settings shows each home's links only while shared history is
          // on; off, no Settings read (startup's included) touches the homes.
          authOverlayStatus: config.models?.codex?.authOverlay === true
            ? await this.readCodexAuthOverlayStatus(codexProfiles)
            : [],
        },
      },
      acpAgents: {
        antigravity: {
          cliPath: this.resolveString(
            config.acpAgents?.antigravity?.cliPath,
            ACP_AGENTS_ANTIGRAVITY_CLI_PATH_ENV,
          ),
          enabled: config.acpAgents?.antigravity?.enabled ?? true,
          ...(config.acpAgents?.antigravity?.automationRestrictionDisabled !== undefined
            ? {
                automationRestrictionDisabled:
                  config.acpAgents.antigravity.automationRestrictionDisabled,
              }
            : {}),
          ...(config.acpAgents?.antigravity?.apiBillingAttestation
            ? {
                apiBillingAttestation:
                  config.acpAgents.antigravity.apiBillingAttestation,
              }
            : {}),
          ...(this.options.readAntigravityBillingStatus
            ? { billingStatus: this.options.readAntigravityBillingStatus() }
            : {}),
        },
        gemini: {
          cliPath: this.resolveString(
            config.acpAgents?.gemini?.cliPath,
            ACP_AGENTS_GEMINI_CLI_PATH_ENV,
          ),
          enabled: config.acpAgents?.gemini?.enabled ?? true,
        },
        grok: {
          cliPath: this.resolveString(
            config.acpAgents?.grok?.cliPath,
            ACP_AGENTS_GROK_CLI_PATH_ENV,
          ),
          enabled: config.acpAgents?.grok?.enabled ?? true,
        },
        kimi: {
          cliPath: this.resolveString(
            config.acpAgents?.kimi?.cliPath,
            ACP_AGENTS_KIMI_CLI_PATH_ENV,
          ),
          enabled: config.acpAgents?.kimi?.enabled ?? true,
        },
        qwen: {
          cliPath: this.resolveString(
            config.acpAgents?.qwen?.cliPath,
            ACP_AGENTS_QWEN_CLI_PATH_ENV,
          ),
          enabled: config.acpAgents?.qwen?.enabled ?? true,
        },
        opencode: {
          cliPath: this.resolveString(
            config.acpAgents?.opencode?.cliPath,
            ACP_AGENTS_OPENCODE_CLI_PATH_ENV,
          ),
          enabled: config.acpAgents?.opencode?.enabled ?? true,
        },
      },
      applications: {
        ...applications,
        ...this.applicationPreferences(config.applications),
        glab: {
          // Derived default: an operator who has never heard of glab gets a
          // resting "off" instead of a red failure for a forge they cannot
          // use, and one who installed it gets the check they came for.
          // An explicit config value always wins over the derivation.
          enabled: this.resolveForgeEnabled("gitlab", glabDiscovery),
          path: this.resolveString(config.applications?.glab?.path, GLAB_COMMAND_ENV),
          host: this.resolveString(config.applications?.glab?.host, GLAB_HOST_ENV),
          hostSelection: {
            value: config.applications?.glab?.hostSelection ?? "all",
            source: config.applications?.glab?.hostSelection ? "config" : "default",
          },
          allowedHosts: {
            value: config.applications?.glab?.allowedHosts ?? [],
            source: config.applications?.glab?.allowedHosts ? "config" : "default",
          },
          discovery: glabDiscovery,
        },
        gh: {
          enabled: this.resolveForgeEnabled("github", ghDiscovery),
          path: this.resolveString(config.applications?.gh?.path, GH_COMMAND_ENV),
          hostSelection: {
            value: config.applications?.gh?.hostSelection ?? "all",
            source: config.applications?.gh?.hostSelection ? "config" : "default",
          },
          allowedHosts: {
            value: config.applications?.gh?.allowedHosts ?? [],
            source: config.applications?.gh?.allowedHosts ? "config" : "default",
          },
          discovery: ghDiscovery,
        },
        git: {
          path: this.resolveString(config.applications?.git?.path, GIT_COMMAND_ENV),
          discovery: gitDiscovery,
          managed: managedGit,
        },
      },
      git: {
        backgroundPrPolling: this.resolveConfigBoolean(
          config.git?.backgroundPrPolling,
          DEFAULT_BACKGROUND_PR_POLLING,
        ),
        prAutoDispatchAllowed: this.resolveConfigBoolean(
          config.git?.prAutoDispatchAllowed,
          DEFAULT_PR_AUTO_DISPATCH_ALLOWED,
        ),
        defaultPrAutoDispatchEnabled: this.resolveConfigBoolean(
          config.git?.defaultPrAutoDispatchEnabled,
          DEFAULT_PR_AUTO_DISPATCH_ENABLED_FOR_NEW_THREADS,
        ),
        mergeConflictWorkflow: config.git?.mergeConflictWorkflow ?? DEFAULT_MERGE_CONFLICT_WORKFLOW,
        watchMergeBuilds: this.resolveConfigBoolean(
          config.git?.watchMergeBuilds,
          DEFAULT_WATCH_MERGE_BUILDS,
        ),
        githubEnterpriseHosts: config.git?.githubEnterpriseHosts ?? DEFAULT_GITHUB_ENTERPRISE_HOSTS,
        githubEnterpriseAccounts: config.git?.githubEnterpriseAccounts ?? [],
        prAutoDispatchBudgetCapacity: this.resolvePrAutoDispatchBudgetNumber(
          config.git?.prAutoDispatchBudgetCapacity,
          DEFAULT_PR_AUTO_DISPATCH_BUDGET_CAPACITY,
          MIN_PR_AUTO_DISPATCH_BUDGET_CAPACITY,
          MAX_PR_AUTO_DISPATCH_BUDGET_CAPACITY,
        ),
        prAutoDispatchBudgetRefillPerMinute:
          this.resolvePrAutoDispatchBudgetNumber(
            config.git?.prAutoDispatchBudgetRefillPerMinute,
            DEFAULT_PR_AUTO_DISPATCH_BUDGET_REFILL_PER_MINUTE,
            MIN_PR_AUTO_DISPATCH_BUDGET_REFILL_PER_MINUTE,
            MAX_PR_AUTO_DISPATCH_BUDGET_REFILL_PER_MINUTE,
          ),
        pausePrAutoDispatchWhenBudgetEmpty: this.resolveConfigBoolean(
          config.git?.pausePrAutoDispatchWhenBudgetEmpty,
          DEFAULT_PAUSE_PR_AUTO_DISPATCH_WHEN_BUDGET_EMPTY,
        ),
        defaultMergeMethod: this.resolveDefaultMergeMethodValue(
          config.git?.defaultMergeMethod,
        ),
        agentTools: this.resolveForgeAgentToolSettings(config.git?.agentTools),
      },
      worktrees: {
        ...this.resolveWorktrees(config.worktrees?.storage, config.worktrees?.baseDirectory),
        archive: normalizeThreadArchivePolicy(config.worktrees?.archive),
        hibernate: normalizeCheckoutHibernationPolicy(config.worktrees?.hibernate),
      },
    };
  }

  resolveThreadArchivePolicy() {
    return normalizeThreadArchivePolicy(this.configStore.read("worktrees")?.archive);
  }

  resolveCheckoutHibernationPolicy() {
    return normalizeCheckoutHibernationPolicy(this.configStore.read("worktrees")?.hibernate);
  }

  /** The retired automatic-archive switch was on: set to true, or never set,
   * since it defaulted on. Only the one-time retirement notice reads it. */
  resolveAutomaticArchiveWasOn(): boolean {
    return this.configStore.read("worktrees")?.archive?.legacyEnabled !== false;
  }

  readMessagingConfig(): ConfigDomainMap["messaging"] {
    return this.configStore.read("messaging");
  }

  readMessagingSettings(): DesktopSettingsSnapshot["messaging"] {
    return resolveMessagingSettingsDomain(this.readMessagingConfig(), this.env);
  }

  readDevelopmentWorkingUpdatesDefault(): DesktopSettingsValue<MessagingToolUpdateMode> {
    // Another instance can save this profile before the local watcher runs.
    const saved = this.configStore.readSavedDevelopmentWorkingUpdatesMode();
    if (this.readMessagingConfig().toolUpdateMode !== saved) {
      this.configStore.reloadFromDisk("watch");
    }
    return this.resolveToolUpdateMode(saved);
  }

  async setDevelopmentWorkingUpdatesDefault(mode: MessagingToolUpdateMode) {
    // Another instance can save this profile before the local watcher runs.
    const saved = this.configStore.readSavedDevelopmentWorkingUpdatesMode();
    const current = this.resolveToolUpdateMode(saved);
    if (current.value === mode) {
      if (this.readMessagingConfig().toolUpdateMode !== saved) {
        this.configStore.reloadFromDisk("watch");
      }
      return { ...current, changed: false };
    }
    const update = await this.writeConfigPatchTargeted({ messaging: { toolUpdateMode: mode } });
    return {
      ...resolveMessagingSettingsDomain(update.values.messaging, this.env).toolUpdateMode,
      changed: true,
    };
  }

  async readMessagingProjection(): Promise<DesktopMessagingSettingsProjection> {
    const override = resolveRuntimeMessagingOverride({
      argv: this.argv,
      env: this.env,
    });
    const secretStorageAvailable = this.options.secretStore.describe().available;
    const [
      telegramBotToken,
      discordBotToken,
      mattermostBotToken,
      mattermostHmacSecret,
      slackBotToken,
      slackAppToken,
      slackSigningSecret,
      feishuAppId,
      feishuAppSecret,
      feishuEncryptKey,
      feishuVerificationToken,
      lineChannelAccessToken,
      lineChannelSecret,
    ] = await Promise.all([
      this.readSecretState(
        "telegramBotToken",
        TELEGRAM_BOT_TOKEN_ENV,
        secretStorageAvailable,
      ),
      this.readSecretState(
        "discordBotToken",
        DISCORD_BOT_TOKEN_ENV,
        secretStorageAvailable,
      ),
      this.readSecretState(
        "mattermostBotToken",
        MATTERMOST_BOT_TOKEN_ENV,
        secretStorageAvailable,
      ),
      this.readSecretState(
        "mattermostHmacSecret",
        MATTERMOST_CALLBACK_HMAC_SECRET_ENV,
        secretStorageAvailable,
      ),
      this.readSecretState(
        "slackBotToken",
        SLACK_BOT_TOKEN_ENV,
        secretStorageAvailable,
      ),
      this.readSecretState(
        "slackAppToken",
        SLACK_APP_TOKEN_ENV,
        secretStorageAvailable,
      ),
      this.readSecretState(
        "slackSigningSecret",
        SLACK_SIGNING_SECRET_ENV,
        secretStorageAvailable,
      ),
      this.readSecretState(
        "feishuAppId",
        FEISHU_APP_ID_ENV,
        secretStorageAvailable,
      ),
      this.readSecretState(
        "feishuAppSecret",
        FEISHU_APP_SECRET_ENV,
        secretStorageAvailable,
      ),
      this.readSecretState(
        "feishuEncryptKey",
        FEISHU_ENCRYPT_KEY_ENV,
        secretStorageAvailable,
      ),
      this.readSecretState(
        "feishuVerificationToken",
        FEISHU_VERIFICATION_TOKEN_ENV,
        secretStorageAvailable,
      ),
      this.readSecretState(
        "lineChannelAccessToken",
        LINE_CHANNEL_ACCESS_TOKEN_ENV,
        secretStorageAvailable,
      ),
      this.readSecretState(
        "lineChannelSecret",
        LINE_CHANNEL_SECRET_ENV,
        secretStorageAvailable,
      ),
    ]);
    const messaging = this.readMessagingSettings();
    return {
      fetchedAt: this.now(),
      messaging: {
        ...messaging,
        telegram: { ...messaging.telegram, botToken: telegramBotToken },
        discord: { ...messaging.discord, botToken: discordBotToken },
        mattermost: {
          ...messaging.mattermost,
          botToken: mattermostBotToken,
          hmacSecret: mattermostHmacSecret,
        },
        slack: {
          ...messaging.slack,
          botToken: slackBotToken,
          appToken: slackAppToken,
          signingSecret: slackSigningSecret,
        },
        feishu: {
          ...messaging.feishu,
          appId: feishuAppId,
          appSecret: feishuAppSecret,
          encryptKey: feishuEncryptKey,
          verificationToken: feishuVerificationToken,
        },
        line: {
          ...messaging.line,
          channelAccessToken: lineChannelAccessToken,
          channelSecret: lineChannelSecret,
        },
      },
      runtime: {
        disabled: override.disabled,
        overrideActive: override.disabled,
        ...(override.disabled
          ? { disabledReasonKind: "explicit_override" as const }
          : {}),
        ...(override.reason ? { disabledReason: override.reason } : {}),
      },
    };
  }

  readFullAccessRiskWarningDismissed(): boolean {
    return this.readExperimentalConfig().fullAccessRiskWarningDismissed
      ?? false;
  }

  readGeneralConfig(): ConfigDomainMap["general"]["settings"] {
    return this.configStore.read("general").settings;
  }

  /** Whether agents receive the variables an environment's setup captured. */
  resolvePassSetupVariablesToAgents(): boolean {
    return this.readGeneralConfig()?.passSetupVariablesToAgents ?? true;
  }

  readExperimentalConfig(): ConfigDomainMap["experimental"] {
    return this.configStore.read("experimental");
  }

  readSavedFactoryAvailability() {
    return this.configStore.read("factory").availability;
  }

  readFederationConfig(): ConfigDomainMap["federation"] {
    return this.configStore.read("federation");
  }

  /** The saved Telemetry export choice, without environment overrides. */
  readObservabilityConfig(): ConfigDomainMap["observability"] {
    return this.configStore.read("observability");
  }

  readModelsConfig(): ConfigDomainMap["models"] {
    return this.configStore.read("models");
  }

  readProvidersConfig(): ConfigDomainMap["providers"] {
    return this.configStore.read("providers");
  }

  readCodexProfiles(): DesktopCodexAuthProfileDiscoverySnapshot {
    const snapshot = structuredClone(this.codexProfiles);
    for (const profile of snapshot.profiles) {
      if (codexAuthState.isBlocked(profile.codexHome)) profile.authenticationRequired = true;
    }
    return snapshot;
  }

  private codexSharedHome(): string | undefined {
    return this.codexProfiles.profiles.find((profile) => profile.source === "default")?.codexHome
      || resolveDefaultCodexHome({ env: this.env });
  }

  /** Auth-profile homes that can link to the shared home: they exist and are not it. */
  private codexOverlayHomes(
    profiles: DesktopCodexAuthProfileDiscoverySnapshot = this.codexProfiles,
  ): DesktopCodexAuthProfileCandidate[] {
    const shared = this.codexSharedHome();
    if (!shared) return [];
    return profiles.profiles.filter((profile) =>
      profile.source !== "default"
      && profile.exists
      && profile.codexHome
      && !isSharedCodexHome(profile.codexHome, shared, process.platform));
  }

  private recordCodexAuthOverlayResult(codexHome: string, result: CodexHomeOverlayResult): void {
    if (result.error) {
      this.codexAuthOverlayErrors.set(codexHome, result.error);
      settingsLog.warn("codex shared history pass failed", { codexHome, error: result.error });
    } else {
      this.codexAuthOverlayErrors.delete(codexHome);
    }
  }

  /**
   * Before a Codex launch: when shared history is on, link the active
   * auth-profile home's history folders to the default home. A failed pass
   * undoes itself and Codex runs on the profile's own folders.
   */
  async prepareCodexHomeOverlay(): Promise<void> {
    if (this.readModelsConfig().codex?.authOverlay !== true) return;
    const shared = this.codexSharedHome();
    const home = this.startupCodexHome;
    if (!shared || !home || isSharedCodexHome(home, shared, process.platform)) return;
    const result = await ensureCodexHomeOverlay({
      overlayHome: home,
      sharedHome: shared,
      fs: this.options.codexHomeOverlayFs ?? nodeCodexHomeOverlayFs,
    });
    this.recordCodexAuthOverlayResult(home, result);
  }

  /** Turning shared history on links every auth-profile home; off removes only PwrAgent's links. */
  private async applyCodexAuthOverlaySetting(enabled: boolean): Promise<void> {
    const shared = this.codexSharedHome();
    if (!shared) return;
    const fs = this.options.codexHomeOverlayFs ?? nodeCodexHomeOverlayFs;
    for (const profile of this.codexOverlayHomes()) {
      const options = { overlayHome: profile.codexHome, sharedHome: shared, fs };
      const result = enabled ? await ensureCodexHomeOverlay(options) : await removeCodexHomeOverlay(options);
      this.recordCodexAuthOverlayResult(profile.codexHome, result);
    }
  }

  private async readCodexAuthOverlayStatus(
    profiles: DesktopCodexAuthProfileDiscoverySnapshot,
  ): Promise<DesktopCodexAuthOverlayProfileStatus[]> {
    const shared = this.codexSharedHome();
    if (!shared) return [];
    const fs = this.options.codexHomeOverlayFs ?? nodeCodexHomeOverlayFs;
    return await Promise.all(this.codexOverlayHomes(profiles).map(async (profile) => {
      const error = this.codexAuthOverlayErrors.get(profile.codexHome);
      const entries = await inspectCodexHomeOverlay({ overlayHome: profile.codexHome, sharedHome: shared, fs })
        .catch(() => []);
      return {
        profile: profile.name,
        displayName: profile.displayName,
        codexHome: profile.codexHome,
        entries,
        ...(error ? { error } : {}),
      };
    }));
  }

  // Applications discovery is config-independent (depends only on this.env
  // + filesystem), so memoize the promise per instance to avoid re-spawning the
  // same probe child processes on every readSettings() call. See the cache
  // field declarations for the Windows-timeout motivation.
  //
  // Git discovery takes the configured path, so it is keyed by it the same way
  // gh discovery is: selecting a different git in Settings has to re-probe,
  // or the pane would keep showing the previous selection as live.
  private discoverGitCommandsCached(
    configuredCommand?: string,
  ): Promise<DesktopGitDiscoverySnapshot> {
    const selectedManaged = this.resolveManagedGitSelection();
    const key = `${configuredCommand?.trim() ?? ""}\0${selectedManaged ?? ""}`;
    if (this.gitDiscoveryCache?.key !== key) {
      const promise = this.commandDiscoveryLifetime.run(
        () => discoverGitCommands({
          configuredCommand,
          env: this.env,
          signal: this.commandDiscoveryLifetime.signal,
          managed: async () => (await listManagedGitGenerations()).map((release) => ({
            generation: release.generation,
            executable: release.executable,
            root: release.root,
            ...(managedGitResolutionFailure(release.generation)
              ? { failure: managedGitResolutionFailure(release.generation) }
              : {}),
          })),
          ...(selectedManaged ? { selectedManaged } : {}),
        }),
        { candidates: [] },
      );
      const cache: NonNullable<typeof this.gitDiscoveryCache> = { key, promise };
      void promise.then((result) => {
        cache.result = result;
      });
      this.gitDiscoveryCache = cache;
    }
    return this.gitDiscoveryCache.promise;
  }

  /** A peer reads only this owner's application inventory and current selections. */
  async readApplications(): Promise<DesktopApplicationsSnapshot> {
    this.peerApplicationsInFlight ??= discoverDesktopApplications({ env: this.env })
      .then(withApplicationIcons)
      .finally(() => { this.peerApplicationsInFlight = undefined; });
    const applications = await this.peerApplicationsInFlight;
    return { ...applications, ...this.applicationPreferences(this.configStore.read("applications")) };
  }

  private applicationPreferences(config: ConfigDomainMap["applications"] | undefined) {
    return {
      preferredEditorId: this.resolveConfigString(config?.editor?.preferredId),
      preferredTerminalId: this.resolveConfigString(config?.terminal?.preferredId),
    };
  }

  private readApplicationsWithIcons(
    source: DesktopApplicationsSnapshot,
  ): Promise<DesktopApplicationsSnapshot> {
    if (this.applicationsWithIcons?.source !== source) {
      this.applicationsWithIcons = { source, snapshot: withApplicationIcons(source) };
    }
    return this.applicationsWithIcons.snapshot;
  }

  private discoverDesktopApplicationsCached(): Promise<DesktopApplicationsSnapshot> {
    this.applicationsDiscoveryPromise ??= discoverDesktopApplications({
      env: this.env,
    }).then((result) => {
      this.applicationsDiscovery = result;
      return result;
    });
    return this.applicationsDiscoveryPromise;
  }

  private discoverGhCommandsCached(
    configuredCommand: string | undefined,
  ): ReturnType<typeof discoverGhCommands> {
    const key = configuredCommand ?? "";
    if (this.ghDiscoveryCache?.key !== key) {
      const promise = this.commandDiscoveryLifetime.run(
        () => discoverGhCommands({
          configuredCommand,
          env: this.env,
          signal: this.commandDiscoveryLifetime.signal,
        }),
        { candidates: [] },
      );
      const cache: NonNullable<typeof this.ghDiscoveryCache> = { key, promise };
      void promise.then((result) => {
        cache.result = result;
      });
      this.ghDiscoveryCache = cache;
    }
    return this.ghDiscoveryCache.promise;
  }

  private discoverGlabCommandsCached(
    configuredCommand: string | undefined,
  ): ReturnType<typeof discoverGlabCommands> {
    const key = configuredCommand ?? "";
    if (this.glabDiscoveryCache?.key !== key) {
      const promise = this.commandDiscoveryLifetime.run(
        () => discoverGlabCommands({
          configuredCommand,
          env: this.env,
          signal: this.commandDiscoveryLifetime.signal,
        }),
        { candidates: [] },
      );
      const cache: NonNullable<typeof this.glabDiscoveryCache> = { key, promise };
      void promise.then((result) => {
        cache.result = result;
      });
      this.glabDiscoveryCache = cache;
    }
    return this.glabDiscoveryCache.promise;
  }

  resolveWorktreeStorage(): DesktopWorktreeStorageLocation {
    const storage = this.configStore.read("worktrees").storage;
    return this.resolveWorktrees(storage)
      .storage.value;
  }

  /** The operator's worktree folder, replacing the home folder for `user-home`. */
  resolveWorktreeFolder(): DesktopWorktreeFolder | undefined {
    const directory = this.configStore.read("worktrees").baseDirectory?.trim();
    return directory ? { directory } : undefined;
  }

  resolveUpdateChannel(): DesktopUpdateChannel {
    const updates = this.configStore.read("updates");
    return this.resolveUpdateSelection(updates).channel
      .value;
  }

  resolveUpdateTrain(): DesktopUpdateTrain {
    const updates = this.configStore.read("updates");
    return this.resolveUpdateSelection(updates).train
      .value;
  }

  resolveDeveloperMode(): boolean {
    return this.resolveConfigBoolean(
      this.readGeneralConfig().developerMode,
      this.defaultDeveloperMode(),
    ).value;
  }

  resolveHotCpuProfilingEnabled(): boolean {
    return this.resolveConfigBoolean(
      this.readGeneralConfig().hotCpuProfilingEnabled,
      false,
    ).value;
  }

  resolveHotCpuProfilingCaptureHeapSnapshot(): boolean {
    return this.resolveConfigBoolean(
      this.readGeneralConfig().hotCpuProfilingCaptureHeapSnapshot,
      false,
    ).value;
  }

  resolveHotCpuProfilingStartDelayMs(): DesktopHotCpuProfileStartDelayMs {
    return this.resolveHotCpuProfileStartDelayMs(
      this.readGeneralConfig().hotCpuProfilingStartDelayMs,
    ).value;
  }

  resolveHotCpuProfilingTriggerMode(): DesktopHotCpuProfileTriggerMode {
    const settings = this.readGeneralConfig();
    return settings.hotCpuProfilingCaptureRules
      ? primaryHotCpuRule(settings.hotCpuProfilingCaptureRules)
      : this.resolveHotCpuProfileTriggerMode(settings.hotCpuProfilingTriggerMode).value;
  }

  resolveHotCpuProfilingSlowburnThresholdPercent(): number {
    const settings = this.readGeneralConfig();
    return this.resolveHotCpuSlowburnThresholdPercent(
      settings.hotCpuProfilingSlowburnThresholdPercent,
      settings.hotCpuProfilingCaptureRules?.slowburn.thresholdPercent,
    ).value;
  }

  resolveHotCpuProfilingHeapSnapshotLimit(): number {
    return this.resolveHotCpuHeapSnapshotLimit(
      this.readGeneralConfig().hotCpuProfilingHeapSnapshotLimit,
    ).value;
  }

  /** Settings → Factory "Require review strictly on the exact final commit". */
  resolveFactoryRequireExactHeadReview(): boolean {
    return this.configStore.read("factory").requireExactHeadReview === true;
  }

  resolveIntegratedTerminalWindowsShell(): DesktopIntegratedTerminalWindowsShell {
    const windowsShell = this.configStore.read("integratedTerminal").windowsShell;
    return this.resolveIntegratedTerminalWindowsShellValue(
      windowsShell,
    ).value;
  }

  resolveConfirmQuitWithInProgressThreads(): boolean {
    return this.resolveConfigBoolean(
      this.readGeneralConfig().confirmQuitWithInProgressThreads,
      true,
    ).value;
  }

  resolveMcpGatewayEnabled(): boolean {
    return this.resolveConfigBoolean(
      this.readConfig().config.general?.mcpGatewayEnabled,
      true,
    ).value;
  }

  resolvePdfAnalysisEnabled(): boolean {
    return this.resolveConfigBoolean(
      this.readGeneralConfig().pdfAnalysisEnabled,
      true,
    ).value;
  }

  resolveTurnRecoverySettings(): DesktopTurnRecoverySettings {
    const turnRecovery = this.readGeneralConfig().turnRecovery;
    return {
      rateLimitAutoContinue: this.resolveConfigBoolean(
        turnRecovery?.rateLimitAutoContinue,
        DEFAULT_RATE_LIMIT_AUTO_CONTINUE,
      ).value,
      transientErrorAutoRetry: this.resolveConfigBoolean(
        turnRecovery?.transientErrorAutoRetry,
        DEFAULT_TRANSIENT_ERROR_AUTO_RETRY,
      ).value,
    };
  }

  /** The operator's bounds on agents' `notify_operator` notices. */
  resolveAgentNotificationLimits(): AgentNotificationLimits {
    const resolved = this.resolveAgentNotificationSettings(
      this.readGeneralConfig().agentNotifications,
    );
    return {
      maxPerThreadPerDay: resolved.maxPerThreadPerDay.value,
      maxPerProfilePerDay: resolved.maxPerProfilePerDay.value,
      maxScheduledPerThread: resolved.maxScheduledPerThread.value,
    };
  }

  private resolveAgentNotificationSettings(
    config: Partial<DesktopAgentNotificationPolicy> | undefined,
  ): NonNullable<DesktopSettingsSnapshot["general"]["agentNotifications"]> {
    const bound = (value: number | undefined, fallback: number): DesktopSettingsValue<number> =>
      value !== undefined && Number.isFinite(value) && value >= 0
        ? { value: Math.min(MAX_AGENT_NOTIFICATION_BOUND, Math.floor(value)), source: "config" }
        : { value: fallback, source: "default" };
    return {
      maxPerThreadPerDay: bound(config?.maxPerThreadPerDay, AGENT_NOTIFICATION_LIMITS_DEFAULT.maxPerThreadPerDay),
      maxPerProfilePerDay: bound(config?.maxPerProfilePerDay, AGENT_NOTIFICATION_LIMITS_DEFAULT.maxPerProfilePerDay),
      maxScheduledPerThread: bound(config?.maxScheduledPerThread, AGENT_NOTIFICATION_LIMITS_DEFAULT.maxScheduledPerThread),
    };
  }

  resolveNotificationsEnabled(): boolean {
    return this.resolveConfigBoolean(
      this.readGeneralConfig().notificationsEnabled,
      false,
    ).value;
  }

  /** Discovery as "Using" shows it: the session's retained command wins. */
  private readActiveCodexDiscovery(
    config: Pick<DesktopSettingsConfig, "models">,
  ): DesktopCodexDiscoverySnapshot {
    const codexDiscoveryCommand = this.resolveActiveCodexCommand(config);
    const provider = this.configStore.read("providers").codex;
    let codexDiscovery = applyOpenAiCodexFallback(
      this.codexDiscoveryCoordinator.peek?.(
        codexDiscoveryCommand,
      ) ?? codexDiscoveryFromProvider(
        this.rejectedStartupCachedCommand ? { ...provider, lastKnownGood: undefined } : provider,
      ),
      this.openAiCodexRuntime,
    );
    // Startup discovery may find the next launch's executable while this
    // process retains its current one. "Using" must describe that selection.
    const sessionCommand = this.sessionCodexCommand;
    if (sessionCommand) {
      const candidates = codexDiscovery.candidates
        .filter((candidate) => candidate.command !== sessionCommand.command)
        .map((candidate) => ({ ...candidate, selected: false }));
      codexDiscovery = {
        ...codexDiscovery,
        selectedCommand: sessionCommand.command,
        selectedSource: sessionCommand.source,
        candidates: [{ ...sessionCommand, executable: true, selected: true }, ...candidates],
      };
    }
    return codexDiscovery;
  }

  /**
   * The Codex PwrAgent launches, with its version and where it came from, for
   * the update check. Waits for a discovery that is already running, and never
   * starts one: an unanswered discovery means there is nothing to check yet.
   */
  async readCodexUpdateTarget(): Promise<CodexUpdateTarget | undefined> {
    await this.codexDiscoveryPromise?.catch(() => undefined);
    const { config } = this.readConfig();
    const discovery = this.readActiveCodexDiscovery(config);
    const managed = this.managedCodexRuntime;
    const selected = discovery.candidates.find((candidate) => candidate.selected);
    const command = managed?.command ?? discovery.selectedCommand;
    const version = managed?.metadata.version ?? selected?.version;
    if (!command || !version) return undefined;
    return {
      command,
      version,
      ...(discovery.selectedSource ? { source: discovery.selectedSource } : {}),
      managedByPwrAgent:
        managed !== undefined || managedCodexTagForCommand(command) !== undefined,
      openAiInstalledByPwrAgent:
        managed === undefined && openAiCodexVersionForCommand(command) !== undefined,
    };
  }

  /**
   * Whether the Codex PwrAgent launches is too old for the newest models, and
   * how its operator would update it. Reads only what discovery and the managed
   * runtime already hold; the one thing it adds is resolving the command's
   * symlinks, cached per command because a projection read is frequent and a
   * Codex install does not move.
   */
  private async readCodexVersionAdvisory(
    discovery: DesktopCodexDiscoverySnapshot,
  ): Promise<DesktopCodexVersionAdvisory | undefined> {
    const managed = this.managedCodexRuntime;
    const selected = discovery.candidates.find((candidate) => candidate.selected);
    const command = managed?.command ?? discovery.selectedCommand;
    const version = managed?.metadata.version ?? selected?.version;
    return await buildCodexVersionAdvisory({
      command,
      version,
      source: discovery.selectedSource,
      managedByPwrAgent:
        managed !== undefined
        || (command !== undefined && managedCodexTagForCommand(command) !== undefined),
      // Never PwrAgent's own build: its notice names OpenAI and the one-click
      // update, not the custom build's update check.
      openAiInstalledByPwrAgent:
        managed === undefined && openAiCodexVersionForCommand(command) !== undefined,
      resolvePath: async (target) => {
        // Keyed on the version too, so an upgrade or reinstall at the same
        // path is looked at again. A failed lookup is not remembered: the
        // path may only be briefly unreadable.
        const key = `${target}\0${version}`;
        const cached = this.codexRealPathCache.get(key);
        if (cached !== undefined) return cached;
        const resolved = await realpath(target).catch(() => undefined);
        if (resolved !== undefined) this.codexRealPathCache.set(key, resolved);
        return resolved;
      },
    });
  }

  resolveTokenMiserGate() {
    return this.configStore.read("experimental").tokenMiserGate ?? "none";
  }

  resolveTokenMiserSummarizer() {
    return this.configStore.read("experimental").tokenMiserSummarizer ?? "off";
  }

  resolveTokenMiserBoundedHelper() {
    return this.configStore.read("experimental").tokenMiserBoundedHelper ?? "deterministic";
  }

  resolveTokenMiserBoundedCommands(): boolean {
    return this.configStore.read("experimental").tokenMiserBoundedCommands ?? false;
  }

  resolveTokenMiserEnabled(): boolean {
    return this.configStore.read("experimental").tokenMiserEnabled ?? false;
  }

  /**
   * Whether PwrAgent's own Codex build is downloaded and preferred: the
   * operator's saved choice, or Token Miser, which only works on that build.
   * Token Miser alone forces it without rewriting the saved choice, so turning
   * Token Miser off hands Codex back to the configured command as before.
   */
  resolveManagedCodexEnabled(): boolean {
    return isManagedCodexWanted(
      this.resolveTokenMiserEnabled(),
      this.configStore.read("models").codex?.managedBuilds ?? false,
    );
  }

  async readManagedCodexTrackTags(): Promise<ManagedCodexTrackLookup | undefined> {
    return this.resolveManagedCodexEnabled() ? await readManagedCodexTrackTags() : undefined;
  }

  /** Which pwrdrvr/codex track the managed runtime follows. */
  resolveManagedCodexBuildChannel(): DesktopUpdateChannel {
    return this.configStore.read("models").codex?.managedBuildChannel
      ?? MANAGED_CODEX_BUILD_CHANNEL_DEFAULT;
  }

  /** `[models.codex.app_server_recycle]` over the defaults. */
  resolveCodexAppServerRecycleSettings(): CodexAppServerRecycleSettings {
    const configured = this.configStore.read("models").codex?.appServerRecycle;
    const defaults = DEFAULT_CODEX_APP_SERVER_RECYCLE_SETTINGS;
    return {
      ...defaults,
      enabled: configured?.enabled ?? defaults.enabled,
      ...(configured?.idleMinutes !== undefined
        ? { idleMs: Math.round(configured.idleMinutes * 60_000) }
        : {}),
      ...(configured?.maxUptimeHours !== undefined
        ? { maxUptimeMs: Math.round(configured.maxUptimeHours * 60 * 60_000) }
        : {}),
      ...(configured?.maxChildProcesses !== undefined
        ? { maxChildProcesses: configured.maxChildProcesses }
        : {}),
      ...(configured?.maxOpenFds !== undefined ? { maxOpenFds: configured.maxOpenFds } : {}),
      ...(configured?.maxOwnRssMb !== undefined
        ? { maxOwnRssBytes: Math.round(configured.maxOwnRssMb * 1024 * 1024) }
        : {}),
      ...(configured?.turnSilentTimeoutSeconds !== undefined
        ? { turnSilentWatchdogMs: Math.round(configured.turnSilentTimeoutSeconds * 1_000) }
        : {}),
    };
  }

  resolveTokenMiserFocusedSummariesEnabled(): boolean {
    return this.configStore.read("experimental").tokenMiserFocusedSummariesEnabled
      ?? false;
  }

  resolveTokenMiserDiagnosticsEnabled(): boolean {
    return this.configStore.read("experimental").tokenMiserDiagnosticsEnabled
      ?? false;
  }

  resolveTokenMiserPollingReviewsEnabled(): boolean {
    return this.configStore.read("experimental").tokenMiserPollingReviewsEnabled
      ?? false;
  }

  resolveTokenMiserDefaultEnabled(): boolean {
    return this.configStore.read("experimental").tokenMiserDefaultEnabled
      ?? true;
  }

  resolveToolOutputAlertPolicy(): DesktopToolOutputAlertPolicy {
    return resolveToolOutputAlertPolicy(this.configStore.read("general"));
  }

  resolveSpendAlertPolicy(): DesktopSpendAlertPolicy {
    return resolveSpendAlertPolicy(this.configStore.read("general"));
  }

  resolveCodexDefaultModeRequestUserInput(): boolean {
    return this.resolveConfigBoolean(
      this.readExperimentalConfig().codexDefaultModeRequestUserInput,
      false,
    ).value;
  }

  resolveCodexAgentToolsMcp(): boolean {
    return this.readExperimentalConfig().codexAgentToolsMcp === true;
  }

  /**
   * The owner reads the native IPC opt-in once and keeps it for its lifetime.
   * Later saves are reported against this value until the owner restarts.
   */
  pinCodexAgentToolsNativeIpc(): boolean {
    this.pinnedCodexAgentToolsNativeIpc ??= this.readExperimentalConfig().codexAgentToolsNativeIpc === true;
    return this.pinnedCodexAgentToolsNativeIpc;
  }

  /** Research is for every local backend and defaults off. */
  resolveResearchEnabled(): boolean {
    return this.readExperimentalConfig().researchEnabled === true;
  }

  /** Federation and local resource checkout tools for agents. On by default. */
  resolveResourceCheckoutsEnabled(): boolean {
    return this.resolveResourceCheckoutSetting(this.readFederationConfig()).value;
  }

  private resolveResourceCheckoutSetting(federation: DesktopSettingsConfig["federation"]): DesktopSettingsValue<boolean> {
    return this.resolveConfigBoolean(federation?.resourceCheckoutsEnabled, true);
  }

  resolveManagedReviewEnabled(): boolean {
    return this.resolveConfigBoolean(
      this.readExperimentalConfig().managedReview,
      false,
    ).value;
  }

  /**
   * The operator's policy for PwrAgent's own forge tools, read from config on
   * every call so a Settings change applies to the next tool call.
   */
  resolveForgeAgentToolPolicy(): ForgeAgentToolPolicy {
    const settings = this.resolveForgeAgentToolSettings(
      this.configStore.read("git")?.agentTools,
    );
    return {
      enabled: settings.enabled.value,
      access: Object.fromEntries(
        FORGE_AGENT_TOOL_GROUPS.map((group) => [group, settings.access[group].value]),
      ) as ForgeAgentToolPolicy["access"],
      rules: settings.rules ?? [],
      ...(settings.unreadableRuleRepositories?.length
        ? { unreadableRuleRepositories: settings.unreadableRuleRepositories }
        : {}),
    };
  }

  /**
   * Set or clear one group of one (repository, agent) project rule, as an
   * approval card's "Always allow" does, and return the saved list. `level`
   * undefined clears the group. Updates are serialized so two cards answered
   * together cannot drop each other's rule; the write goes through the same
   * targeted path as Settings, so only `[[git.agent_tools.rules]]` changes.
   */
  async upsertForgeAgentToolRule(update: {
    repository: string;
    agent: ForgeAgentRuleAgent;
    group: ForgeAgentToolRuleGroup;
    level: ForgeAgentToolAccess | undefined;
  }): Promise<ForgeAgentToolRule[]> {
    const write = this.forgeAgentToolRuleWrites.then(async () => {
      const current = this.configStore.read("git")?.agentTools?.rules ?? [];
      const rules = upsertForgeAgentToolRule(current, update);
      await this.writeConfigPatchTargeted({ git: { agentTools: { rules } } });
      return rules;
    });
    this.forgeAgentToolRuleWrites = write.catch(() => undefined);
    return await write;
  }

  private resolveForgeAgentToolSettings(
    config:
      | {
        enabled?: boolean;
        access?: Partial<ForgeAgentToolPolicy["access"]>;
        rules?: ForgeAgentToolRule[];
        unreadableRuleRepositories?: string[];
      }
      | undefined,
  ): DesktopSettingsSnapshot["git"]["agentTools"] {
    return {
      enabled: this.resolveConfigBoolean(
        config?.enabled,
        DEFAULT_FORGE_AGENT_TOOL_POLICY.enabled,
      ),
      access: Object.fromEntries(
        FORGE_AGENT_TOOL_GROUPS.map((group) => {
          const configValue = config?.access?.[group];
          return [group, {
            value: configValue ?? DEFAULT_FORGE_AGENT_TOOL_POLICY.access[group],
            source: configValue === undefined ? "default" : "config",
          }];
        }),
      ) as DesktopSettingsSnapshot["git"]["agentTools"]["access"],
      rules: config?.rules ?? [],
      ...(config?.unreadableRuleRepositories?.length
        ? { unreadableRuleRepositories: config.unreadableRuleRepositories }
        : {}),
    };
  }

  /** What a to-do card's merge button does when its project has no pick. */
  resolveDefaultMergeMethod(): ThreadTodoMergeMethod {
    return this.resolveDefaultMergeMethodValue(
      this.configStore.read("git")?.defaultMergeMethod,
    ).value;
  }

  /**
   * `[git] github_enterprise_hosts`, as written. The CI run URL parser
   * validates each entry and matches hosts exactly.
   */
  resolveGithubEnterpriseHosts(): string[] {
    return this.configStore.read("git")?.githubEnterpriseHosts?.value ?? [];
  }

  resolveGithubEnterpriseAccount(host: string): string | undefined {
    return this.configStore.read("git")?.githubEnterpriseAccounts?.find((account) => account.host === host)?.login;
  }


  /** `[git] watch_merge_builds`: arm a merge build watch when a thread's PR merges. */
  resolveWatchMergeBuilds(): boolean {
    return this.resolveConfigBoolean(
      this.configStore.read("git")?.watchMergeBuilds,
      DEFAULT_WATCH_MERGE_BUILDS,
    ).value;
  }

  resolveMergeConflictWorkflow() {
    return this.configStore.read("git")?.mergeConflictWorkflow ?? DEFAULT_MERGE_CONFLICT_WORKFLOW;
  }

  resolveDefaultPrAutoDispatchEnabled(): boolean {
    const git = this.configStore.read("git");
    return this.resolveConfigBoolean(
      git?.defaultPrAutoDispatchEnabled,
      DEFAULT_PR_AUTO_DISPATCH_ENABLED_FOR_NEW_THREADS,
    ).value;
  }

  /**
   * Raw read of the persisted onboarding-completed state. Returns
   * `true` when the wizard has run or when the profile predates the
   * `[onboarding]` table (treated as `"migrated"`). Returns `false`
   * only when the per-profile `config.toml` contains an explicit
   * `[onboarding] completed = false` marker — which is written exactly
   * once, when the profile dir is newly created. See
   * `ensureNamedProfileExists` in `profile.ts`.
   *
   * Callers that want the *gate* behavior (defer the Codex
   * `listThreads` probe) should call `isCodexBootstrapDeferred()`
   * instead — it consults `ONBOARDING_CODEX_GATE_ENABLED` first so the
   * gate stays dormant until the wizard PR flips the constant.
   */
  resolveOnboardingCompleted(): boolean {
    return this.configStore.read("onboarding").completed;
  }

  /**
   * Gate for the deferred Codex `listThreads` probe. Returns `true`
   * only when (a) the gate feature is enabled and (b) the persisted
   * onboarding state says the wizard has not yet completed. Defaults
   * to `false` while the gate is dormant so call sites have no
   * behavior change between this PR and the wizard PR's rebase.
   */
  isCodexBootstrapDeferred(): boolean {
    if (!ONBOARDING_CODEX_GATE_ENABLED) {
      return false;
    }
    return !this.resolveOnboardingCompleted();
  }

  async writeConfigPatchTargeted(
    patch: DesktopSettingsConfigPatch,
    discoveryPermit?: ProviderDiscoveryPermit,
  ): Promise<ConfigUpdateResult<keyof ConfigDomainMap>> {
    const codex = patch.models?.codex;
    // A managed switch drops the retained selection itself before it notifies
    // runtimes, and its write awaits their listeners: holding launches there
    // could deadlock a client that drains a launch as it closes.
    if (!discoveryPermit || codex?.path === undefined
      || codex.managedBuilds !== undefined
      || patch.experimental?.tokenMiserEnabled !== undefined) {
      return await this.writeConfigPatchUnheld(patch, discoveryPermit);
    }
    // The write publishes the providers domain, which starts a new Codex app
    // server at once; the retained selection is dropped only by the discovery
    // at the end of the write. Hold launches until then, so the new server
    // runs the executable this write selects rather than the one it replaces.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    this.codexSelectionWrite = gate;
    try {
      return await this.writeConfigPatchUnheld(patch, discoveryPermit);
    } finally {
      if (this.codexSelectionWrite === gate) this.codexSelectionWrite = undefined;
      release();
    }
  }

  async readFactoryDecisionBindings() {
    const models = this.readModelsConfig();
    const keys = this.readApiKeyRecords();
    const openai = factoryDecisionBinding(true, models, keys);
    const jev = factoryDecisionBinding(false, models, keys);
    // Match provider precedence without resolving any secret. Neither environment nor
    // legacy fallback has a verifiable association with the operator's named account.
    const [openaiPresent, jevPresent] = await Promise.all([
      openai && !readEnvString(this.env, OPENAI_DECISIONS_API_KEY_ENV)
        && this.hasBoundApiKey("openai_decisions", models.openaiDecisions?.apiKeyId),
      jev && this.hasBoundApiKey("decision_jev", models.decisionModels?.jev?.apiKeyId),
    ]);
    return { openai: openaiPresent ? openai : undefined, jev: jevPresent ? jev : undefined };
  }

  async saveFactoryProjectSetup(
    projectWorkflow: NonNullable<NonNullable<DesktopSettingsConfigPatch["factory"]>["projectWorkflow"]>,
    expectedFactoryRevision: string,
    operatorTracking?: boolean,
    expectedDecisionRevision?: string,
    operatorGrants?: readonly import("@pwragent/shared/setup-proposal").FactorySetupGrant[],
    fleetScope?: FactorySetupFleetScope,
  ) {
    const saved = await this.writeConfigPatchUnheld({ factory: { projectWorkflow } }, undefined, {
      expectedFactoryRevision, operatorTracking, expectedDecisionRevision, operatorGrants, fleetScope,
    });
    return saved.values.factory.workflowLibrary ?? { workflows: [], snippets: [], assignments: {} };
  }

  async activateManagedEmbeddings(expectedEmbeddings: ConfigDomainMap["models"]["embeddings"]): Promise<void> {
    await this.writeConfigPatchUnheld(
      { models: { embeddings: { provider: "local", managedLocal: true } } },
      undefined,
      { expectedEmbeddings },
    );
  }

  /**
   * The providers this patch switches on whose credential is already here.
   * Credentials cannot be saved before the safety principles are
   * acknowledged, and ones older than that rule belong to an operator who was
   * already connected. Either way, off and on again is not a new connection.
   *
   * Synchronous on purpose: awaiting here would let a later "off" write land
   * before this "on".
   */
  private readConnectedMessagingProviders(
    patch: DesktopSettingsConfigPatch,
  ): ReadonlySet<string> {
    return new Set(MESSAGING_PROVIDER_CREDENTIALS
      .filter(([provider, secret, envKey]) =>
        patch.messaging?.[provider]?.enabled === true
        && (readEnvString(this.env, envKey) !== undefined
          || this.hasStoredSecret(secret)))
      .map(([provider]) => provider));
  }

  /** Presence only; an unreadable store counts as empty. */
  private hasStoredSecret(secret: DesktopSettingsSecretName): boolean {
    try {
      return this.options.secretStore.hasSecretSync?.(secret) ?? false;
    } catch {
      return false;
    }
  }

  private async writeConfigPatchUnheld(
    patch: DesktopSettingsConfigPatch,
    discoveryPermit?: ProviderDiscoveryPermit,
    guard?: DesktopConfigWriteGuard,
  ): Promise<ConfigUpdateResult<keyof ConfigDomainMap>> {
    if (patch.general?.hotCpuProfilingCaptureRules !== undefined) {
      assertHotCpuCaptureRules(patch.general.hotCpuProfilingCaptureRules);
    }
    if (patch.network?.proxy) {
      assertNetworkProxyPatch(patch.network.proxy, this.configStore.read("network").proxy);
    }
    const embeddingPatch = patch.models?.embeddings;
    if (embeddingPatch?.apiKeyId) {
      const resolved = resolveEmbeddingSettings(embeddingPatch);
      const keys = patch.apiKeys?.keys ?? this.readApiKeyRecords();
      if (!resolved || !eligibleEmbeddingKey(resolved, keys)) {
        throw new Error("Choose an embedding API key authorized for the selected provider and endpoint.");
      }
    }
    const fileStatus = this.configStore.fileStatus();
    if (fileStatus.kind === "invalid") {
      throw new Error(
        `Cannot save settings because ${this.configPath} could not be parsed: ${fileStatus.error}`,
      );
    }
    // What matters is whether PwrAgent's Codex build is wanted before and
    // after this write, from either of the two things that want it. Turning
    // Token Miser off while the operator also asked for the build changes
    // nothing here, and neither does turning the build off under Token Miser.
    const managedCodexBefore = this.resolveManagedCodexEnabled();
    const managedCodexAfter = isManagedCodexWanted(
      patch.experimental?.tokenMiserEnabled ?? this.resolveTokenMiserEnabled(),
      patch.models?.codex?.managedBuilds
        ?? this.configStore.read("models").codex?.managedBuilds
        ?? false,
    );
    const enablingManagedCodex = managedCodexAfter && !managedCodexBefore;
    const disablingManagedCodex = !managedCodexAfter && managedCodexBefore;
    const managedCodexPatched =
      patch.experimental?.tokenMiserEnabled !== undefined
      || patch.models?.codex?.managedBuilds !== undefined;
    // A new track while the build stays on: install that track's build now,
    // even when it is a step back from what is running. Moving from
    // Prerelease to Latest is a downgrade on purpose. Enabling installs the
    // saved track before the write lands, so it does not need a second check.
    const switchingManagedCodexTrack =
      patch.models?.codex?.managedBuildChannel !== undefined
      && managedCodexAfter
      && !enablingManagedCodex;
    // The switch is a transaction from the operator's perspective: acquire a
    // usable managed Codex first, then persist availability. A failed first
    // install leaves the feature off instead of selecting an arbitrary Codex.
    if (enablingManagedCodex && this.options.ensureManagedCodexRuntime) {
      assertProviderDiscoveryPermit(discoveryPermit, [
        "settings-user-action",
        "setup-user-action",
      ]);
      // Install the track this write saves, not the one it replaces.
      this.managedCodexRuntime = await this.options.ensureManagedCodexRuntime({
        checkMode: "force",
        channel: patch.models?.codex?.managedBuildChannel
          ?? this.resolveManagedCodexBuildChannel(),
      });
    }
    if (disablingManagedCodex) {
      this.abortManagedCodexUpdate();
    }
    // Bind pre-upgrade, proxy-only tokens to the original peer before any reassignment.
    if (patch.federation?.outpostModelProxies && this.resolveOutpostModelProxies().some((old) =>
      !patch.federation?.outpostModelProxies?.some((next) =>
        next.id === old.id && next.authorizedPeerId === old.authorizedPeerId))) {
      const prepared = await this.prepareOutpostModelProxyPlaceholders(false);
      if (prepared.error && patch.federation.outpostModelProxies.some((next) =>
        this.resolveOutpostModelProxies().some((old) => old.id === next.id && old.authorizedPeerId !== next.authorizedPeerId))) {
        throw new Error("Unlock Secure Storage before reassigning a proxy placeholder.");
      }
    }
    const update = await this.configStore.write(
      patch,
      CONFIG_DOMAIN_KEYS,
      guard,
      this.readConnectedMessagingProviders(patch),
    );
    if (patch.models?.codex?.providers !== undefined) {
      this.emitCodexModelProviderKeysChanged();
    }
    if (patch.models?.codex?.authOverlay !== undefined) {
      await this.applyCodexAuthOverlaySetting(patch.models.codex.authOverlay);
    }
    if (patch.federation?.outpostModelProxies !== undefined) {
      const validIds = new Set(this.resolveOutpostModelProxies().flatMap((entry) =>
        [entry.id, ...outpostProxyPeers(entry).map((peer) => outpostProxyGrantId(entry.id, peer))]));
      await this.pruneOutpostModelProxyPlaceholders(validIds);
    }
    if (
      patch.models?.codex?.path !== undefined
      || managedCodexPatched
    ) {
      this.codexDiscoveryCoordinator.invalidate();
    }
    // Fan out appearance updates to every open window so aux surfaces
    // (changelog, app-log, license, messaging activity) re-apply their
    // <html data-*> attributes live instead of staying stuck on
    // whatever theme they bootstrapped with at window creation. We
    // only fire when the patch *touches* appearance — most settings
    // writes are unrelated and shouldn't churn other windows.
    const appearancePatch = patch.general?.appearance;
    if (
      appearancePatch
      && (appearancePatch.theme !== undefined
        || appearancePatch.darkTheme !== undefined
        || appearancePatch.lightTheme !== undefined
        || appearancePatch.density !== undefined
        || appearancePatch.sidebarTextSize !== undefined
        || appearancePatch.transcriptTextSize !== undefined
        || appearancePatch.calmMotion !== undefined
        || appearancePatch.fonts !== undefined)
    ) {
      const next = update.values.general?.appearance;
      this.options.onAppearanceChange?.({
        theme: next?.theme ?? DESKTOP_APPEARANCE_THEME_DEFAULT,
        darkTheme: next?.darkTheme ?? DESKTOP_DARK_THEME_DEFAULT,
        lightTheme: next?.lightTheme ?? DESKTOP_LIGHT_THEME_DEFAULT,
        density: next?.density ?? DESKTOP_APPEARANCE_DENSITY_DEFAULT,
        sidebarTextSize:
          next?.sidebarTextSize ?? DESKTOP_TEXT_SIZE_DEFAULT,
        transcriptTextSize:
          next?.transcriptTextSize ?? DESKTOP_TEXT_SIZE_DEFAULT,
        calmMotion: next?.calmMotion ?? false,
        fonts: { ...DESKTOP_APPEARANCE_FONTS_DEFAULT, ...next?.fonts },
      });
    }
    // Any successful write notifies generic listeners so main-process services
    // (e.g. the background PR poller) can react to a changed experimental flag
    // without waiting for the next navigation snapshot to re-read settings.
    for (const listener of this.configWriteListeners) {
      try {
        listener();
      } catch {
        // Listeners are best-effort side effects; never fail a settings write.
      }
    }
    if (managedCodexPatched) {
      await this.managedCodexRuntimeSwitchAttempt;
    }
    if (
      discoveryPermit
      && (
        patch.models?.codex?.path !== undefined
        || disablingManagedCodex
        || switchingManagedCodexTrack
      )
    ) {
      // Saving a path (including auto discovery) changes the executable.
      // Validate and publish its selection before returning the write snapshot,
      // and release the previous session pin through the explicit refresh path.
      if (disablingManagedCodex) this.managedCodexRuntime = undefined;
      await this.refreshCodexDiscovery(discoveryPermit);
    }
    return update;
  }

  /**
   * Subscribe to successful config writes. Returns an unsubscribe function.
   * Fires after the write lands, so a listener that re-reads settings sees the
   * new value. Kept generic (not keyed to a section) — callers cheaply re-read
   * only what they care about.
   */
  onConfigWritten(listener: () => void): () => void {
    this.configWriteListeners.add(listener);
    return () => {
      this.configWriteListeners.delete(listener);
    };
  }

  readSecretStorageState() {
    return { ...this.options.secretStore.describe() };
  }

  async replaceSecret(
    secret: DesktopSettingsSecretName,
    value: string,
  ): Promise<DesktopSettingsSecretState> {
    if (secret.startsWith("telegramBotToken:")) throw new Error("Use Telegram connection setup to save this credential.");
    if (isApiKeySecretName(secret)) throw new Error("Use API Keys settings to manage named API keys.");
    if (secret === "outpostModelProxyPlaceholders") {
      throw new Error("Use Outpost Model Proxies settings to manage proxy placeholder tokens.");
    }
    if (isMessagingRuntimeSecret(secret)) {
      this.configStore.requireSavedMessagingSafetyAcknowledgment();
    }
    if (secret === "telegramBotToken") {
      const existing = this.readConfiguredTelegramConnections();
      const legacy = existing?.find((connection) => connection.legacy);
      if (existing !== undefined) {
        if (!legacy) throw new Error("Select a saved Telegram connection to change its credential.");
        return await this.serializeTelegramSettings(async () => {
          await this.saveVerifiedTelegramConnectionToken(legacy, value.trim());
          await this.options.secretStore.setSecret(secret, value.trim());
          return await this.readAndPublishSecretState(secret);
        });
      }
    }
    await this.options.secretStore.setSecret(secret, value);
    return await this.readAndPublishSecretState(secret);
  }

  async clearSecret(
    secret: DesktopSettingsSecretName,
  ): Promise<DesktopSettingsSecretState> {
    if (secret.startsWith("telegramBotToken:")) throw new Error("Use Telegram connection settings to remove this credential.");
    if (isApiKeySecretName(secret)) throw new Error("Use API Keys settings to remove named API keys.");
    if (secret === "outpostModelProxyPlaceholders") {
      throw new Error("Use Outpost Model Proxies settings to remove proxy placeholder tokens.");
    }
    if (secret === "telegramBotToken" && this.readConfiguredTelegramConnections() !== undefined) {
      throw new Error("Disable the Telegram connection to stop using it.");
    }
    await this.options.secretStore.deleteSecret(secret);
    return await this.readAndPublishSecretState(secret);
  }

  /** Startup diagnostics inspect host tags without unlocking or replacing keys. */
  async readFederationKeyAccessErrors(): Promise<Array<{ name: DesktopSettingsSecretName; reason: string }>> {
    const errors: Array<{ name: DesktopSettingsSecretName; reason: string }> = [];
    for (const name of ["federationInstancePrivateKey", "federationNoiseStaticPrivateKey"] as const) {
      await this.options.secretStore.hasSecret(name);
      const reason = this.options.secretStore.getSecretAccessError?.(name);
      if (reason) errors.push({ name, reason });
    }
    return errors;
  }

  async getOrCreateFederationIdentityKeyPair(): Promise<FederationIdentityKeyPair> {
    const existing = await this.options.secretStore.getSecret(
      "federationInstancePrivateKey",
    );
    if (existing) {
      return {
        privateKeyPem: existing,
        publicKeyPem: publicKeyPemFromPrivateKey(existing),
      };
    }
    this.assertFederationKeyMaterialWritable("federationInstancePrivateKey");
    const keyPair = generateFederationIdentityKeyPair();
    await this.options.secretStore.setSecret(
      "federationInstancePrivateKey",
      keyPair.privateKeyPem,
    );
    return keyPair;
  }

  /**
   * Refuse to mint a replacement federation key when a stored one exists
   * but cannot be read, or when secret storage cannot persist a new one.
   * Silently generating a fresh key here is how a previously-working
   * pairing turns into "the key was invalid": every peer that pinned the
   * old key rejects the new identity with no explanation. Failing loudly
   * lets the operator rotate deliberately (Forget gateway + fresh invite)
   * instead of by accident.
   */
  private assertFederationKeyMaterialWritable(
    name: "federationInstancePrivateKey" | "federationNoiseStaticPrivateKey",
  ): void {
    const accessError = this.options.secretStore.getSecretAccessError?.(name);
    if (accessError) {
      throw new Error(
        `The stored federation key cannot be decrypted (${accessError}) ` +
          "PwrAgent will not silently replace it because peers pin this key. " +
          "To rotate deliberately, forget the gateway pairing in Settings → Federation and import a fresh invite.",
      );
    }
    const storage = this.options.secretStore.describe();
    if (!storage.available) {
      throw new Error(
        "Federation requires secret storage for its key material, but secret storage is unavailable" +
          `${storage.unavailableReason ? `: ${storage.unavailableReason}` : "."}`,
      );
    }
  }

  async resolveFederationCloudflareCredentials(): Promise<{
    clientCertificate?: string;
    clientPrivateKey?: string;
    accessClientId?: string;
    accessClientSecret?: string;
  }> {
    const [
      clientCertificate,
      clientPrivateKey,
      accessClientId,
      accessClientSecret,
    ] = await Promise.all([
      this.options.secretStore.getSecret(
        "federationCloudflareClientCertificate",
      ),
      this.options.secretStore.getSecret(
        "federationCloudflareClientPrivateKey",
      ),
      this.options.secretStore.getSecret(
        "federationCloudflareAccessClientId",
      ),
      this.options.secretStore.getSecret(
        "federationCloudflareAccessClientSecret",
      ),
    ]);
    return {
      clientCertificate,
      clientPrivateKey,
      accessClientId,
      accessClientSecret,
    };
  }

  async getOrCreateFederationNoiseStaticKeyPair(): Promise<FederationNoiseStaticKeyPair> {
    const existing = await this.options.secretStore.getSecret(
      "federationNoiseStaticPrivateKey",
    );
    if (existing) {
      return {
        privateKeyBase64: existing,
        publicKeyBase64: noisePublicKeyBase64FromPrivateBase64(existing),
      };
    }
    this.assertFederationKeyMaterialWritable("federationNoiseStaticPrivateKey");
    const keyPair = generateFederationNoiseStaticKeyPair();
    await this.options.secretStore.setSecret(
      "federationNoiseStaticPrivateKey",
      keyPair.privateKeyBase64,
    );
    return keyPair;
  }

  async resolvePwrSnapMcpCredential(): Promise<string | undefined> {
    return await this.options.secretStore.getSecret("pwrsnapMcpCredential");
  }

  async resolveMcpConnectionCredentials(): Promise<string | undefined> {
    return await this.options.secretStore.getSecret("mcpConnectionCredentials");
  }

  async saveMcpConnectionCredentials(value: string): Promise<void> {
    await this.options.secretStore.setSecret("mcpConnectionCredentials", value);
  }

  async clearMcpConnectionCredentials(): Promise<void> {
    await this.options.secretStore.deleteSecret("mcpConnectionCredentials");
  }

  /** Local command connections' secret environment values, one encrypted blob. */
  async resolveMcpStdioConnectionSecrets(): Promise<string | undefined> {
    return await this.options.secretStore.getSecret("mcpStdioConnectionSecrets");
  }

  async saveMcpStdioConnectionSecrets(value: string): Promise<void> {
    await this.options.secretStore.setSecret("mcpStdioConnectionSecrets", value);
  }

  async clearMcpStdioConnectionSecrets(): Promise<void> {
    await this.options.secretStore.deleteSecret("mcpStdioConnectionSecrets");
  }

  /** Remote HTTP connections' secret headers and OAuth client secrets, one encrypted blob. */
  async resolveMcpRemoteConnectionSecrets(): Promise<string | undefined> {
    return await this.options.secretStore.getSecret("mcpRemoteConnectionSecrets");
  }

  async saveMcpRemoteConnectionSecrets(value: string): Promise<void> {
    await this.options.secretStore.setSecret("mcpRemoteConnectionSecrets", value);
  }

  async clearMcpRemoteConnectionSecrets(): Promise<void> {
    await this.options.secretStore.deleteSecret("mcpRemoteConnectionSecrets");
  }

  async savePwrSnapMcpCredential(value: string): Promise<void> {
    await this.options.secretStore.setSecret("pwrsnapMcpCredential", value);
  }

  async clearPwrSnapMcpCredential(): Promise<void> {
    await this.options.secretStore.deleteSecret("pwrsnapMcpCredential");
  }

  /**
   * The stored MathOS Platform API key, for the Open Math Harness bridge's
   * environment only. Read when the owner starts the bridge; never projected
   * into a snapshot, IPC reply, agent tool or model request.
   */
  /** Presence of the MathOS Platform key, without decrypting it. */
  async hasMathosPlatformApiKey(): Promise<boolean> {
    const research = this.configStore.read("research");
    const origin = research.mathos?.origin ?? MATHOS_PLATFORM_DEFAULT_ORIGIN;
    if (await this.hasBoundApiKey("research_mathos", research.mathos?.apiKeyId, origin)) {
      return true;
    }
    return await this.options.secretStore.hasSecret("mathosPlatformApiKey");
  }

  resolveMathosPlatformApiKeySync(): string | undefined {
    const research = this.configStore.read("research");
    const origin = research.mathos?.origin ?? MATHOS_PLATFORM_DEFAULT_ORIGIN;
    const bound = this.resolveBoundApiKeySync("research_mathos", research.mathos?.apiKeyId, origin);
    if (bound) return bound;
    // A store that cannot be read throws, so the bridge never starts silently signed out.
    return this.options.secretStore.getSecretSync?.("mathosPlatformApiKey") || undefined;
  }

  /**
   * Ordered resolution for the Research custom bridge model:
   * (1) configured `api_key_env` process env var -> (2) bound `research.harness.api_key_id`
   * validated against `research_harness_model` & endpoint origin.
   */
  resolveResearchHarnessModelApiKeySync(
    harness?: ResearchHarnessConfig,
    env: NodeJS.ProcessEnv = this.env,
  ): string | undefined {
    const config = harness ?? this.configStore.read("research").harness;
    if (!config) return undefined;
    const fromEnv = config.apiKeyEnv ? readEnvString(env, config.apiKeyEnv) : undefined;
    if (fromEnv) return fromEnv;
    return this.resolveBoundApiKeySync("research_harness_model", config.apiKeyId, config.endpoint);
  }

  hasResearchHarnessModelApiKeySync(
    harness?: ResearchHarnessConfig,
    env: NodeJS.ProcessEnv = this.env,
  ): boolean {
    const config = harness ?? this.configStore.read("research").harness;
    if (!config) return false;
    if (config.apiKeyEnv && Boolean(readEnvString(env, config.apiKeyEnv))) return true;
    const record = this.findEligibleBoundKeyRecord("research_harness_model", config.apiKeyId, config.endpoint);
    if (!record) return false;
    return Boolean(this.options.secretStore.hasSecretSync?.(apiKeySecretName(record.id)));
  }

  /** Whether a Research bridge model key is configured (env or stored vault slot). Never decrypts. */
  async hasResearchHarnessModelApiKey(
    harness?: ResearchHarnessConfig,
    env: NodeJS.ProcessEnv = this.env,
  ): Promise<boolean> {
    const config = harness ?? this.configStore.read("research").harness;
    if (!config) return false;
    if (config.apiKeyEnv && Boolean(readEnvString(env, config.apiKeyEnv))) return true;
    return await this.hasBoundApiKey("research_harness_model", config.apiKeyId, config.endpoint);
  }

  async resolvePwrGitMcpCredential(): Promise<string | undefined> {
    return await this.options.secretStore.getSecret("pwrgitMcpCredential");
  }

  async savePwrGitMcpCredential(value: string): Promise<void> {
    await this.options.secretStore.setSecret("pwrgitMcpCredential", value);
  }

  async clearPwrGitMcpCredential(): Promise<void> {
    await this.options.secretStore.deleteSecret("pwrgitMcpCredential");
  }

  resolveTelegramBotTokenSync(): string | undefined {
    const migrated = this.readConfiguredTelegramConnections();
    if (migrated !== undefined) {
      const legacy = migrated.find((connection) => connection.legacy);
      return legacy && this.resolveTelegramConnectionTokenSync(legacy.id);
    }
    return readEnvString(this.env, TELEGRAM_BOT_TOKEN_ENV)
      ?? readEnvString(this.env, "TELEGRAM_BOT_TOKEN")
      ?? this.options.secretStore.getSecretSync?.("telegramBotToken");
  }

  readConfiguredTelegramConnections(): DesktopTelegramConnection[] | undefined {
    return this.readMessagingConfig().telegram?.connections;
  }

  resolveTelegramConnectionTokenSync(id: string): string | undefined {
    return this.options.secretStore.getSecretSync?.(telegramConnectionSecretName(id));
  }

  private telegramConnectionSave: Promise<unknown> = Promise.resolve();

  saveTelegramConnection(input: SaveTelegramConnectionRequest): Promise<void> {
    return this.serializeTelegramSettings(async () => {
      this.configStore.reloadFromDisk("watch");
      if (this.readMessagingConfig().telegram?.invalidConnections) {
        throw new Error("Correct the malformed Telegram connections in config.toml before saving.");
      }
      if (input.kind === "add") await this.addTelegramConnection(input);
      else await this.updateTelegramConnection(input);
    });
  }

  private serializeTelegramSettings<T>(operation: () => Promise<T>): Promise<T> {
    const save = this.telegramConnectionSave.then(operation);
    this.telegramConnectionSave = save.catch(() => undefined);
    return save;
  }

  private async saveVerifiedTelegramConnectionToken(connection: DesktopTelegramConnection, token: string): Promise<void> {
    if (telegramBotAccountId(token) !== connection.botAccountId
      || await this.options.verifyTelegramConnectionToken?.(token) !== connection.botAccountId) {
      throw new Error("Telegram could not verify this token for the existing bot account.");
    }
    const name = telegramConnectionSecretName(connection.id);
    await this.options.secretStore.setSecret(name, token);
    if (this.options.secretStore.getSecretSync?.(name) !== token) {
      throw new Error("The Telegram credential could not be saved in encrypted storage.");
    }
  }

  private async updateTelegramConnection(input: Exclude<SaveTelegramConnectionRequest, { kind: "add" }>): Promise<void> {
    const current = this.readConfiguredTelegramConnections() ?? [];
    const connection = current.find((row) => row.id === input.id && !row.legacy);
    if (!connection) throw new Error("This Telegram connection is unavailable.");
    if (input.kind === "remove") {
      // Delete before publishing so an interrupted removal can be retried
      // with the saved row and the named token already unavailable.
      await this.options.secretStore.deleteSecret(telegramConnectionSecretName(connection.id));
      this.options.releaseTelegramConnectionId?.(`new:${connection.botAccountId}`, connection.id);
      await this.writeConfigPatchTargeted({ messaging: { telegram: {
        connections: current.filter((row) => row.id !== connection.id),
      } } });
      return;
    }
    const displayName = input.displayName.trim();
    if (!displayName || displayName.length > 100) throw new Error("Enter a connection name.");
    if (current.some((row) => row.id !== connection.id && row.displayName.toLowerCase() === displayName.toLowerCase())) {
      throw new Error("Choose a different name for this Telegram connection.");
    }
    if (input.enabled || input.token !== undefined) {
      this.configStore.requireSavedMessagingSafetyAcknowledgment();
      const token = input.token?.trim() ?? this.resolveTelegramConnectionTokenSync(connection.id);
      if (!token) throw new Error("Save a bot token before enabling this connection.");
      if (input.token !== undefined) await this.saveVerifiedTelegramConnectionToken(connection, token);
      else if (input.enabled && !connection.enabled
        && await this.options.verifyTelegramConnectionToken?.(token) !== connection.botAccountId) {
        throw new Error("Telegram could not verify this bot. Check the token and try again.");
      }
    }
    this.configStore.reloadFromDisk("watch");
    if (this.readMessagingConfig().telegram?.invalidConnections
      || JSON.stringify(this.readConfiguredTelegramConnections()) !== JSON.stringify(current)) {
      throw new Error("Telegram settings changed during setup. Try saving again.");
    }
    await this.writeConfigPatchTargeted({ messaging: { telegram: {
      connections: current.map((row) => row.id === connection.id ? { ...row, displayName, enabled: input.enabled } : row),
    } } });
  }

  private async addTelegramConnection(input: { displayName: string; token: string }): Promise<DesktopTelegramConnection> {
    this.configStore.requireSavedMessagingSafetyAcknowledgment();
    const verify = this.options.verifyTelegramConnectionToken;
    const reserve = this.options.reserveTelegramConnectionId;
    if (!verify || !reserve) throw new Error("Telegram connection setup is unavailable.");
    const displayName = input.displayName.trim();
    if (!displayName || displayName.length > 100 || !input.token.trim()) throw new Error("Enter a connection name and bot token.");
    const previous = this.readConfiguredTelegramConnections();
    const existing = previous ?? [];
    if (existing.length >= 2) throw new Error("This profile already has two Telegram connections.");
    if (existing.some((connection) => connection.displayName.toLowerCase() === displayName.toLowerCase())) {
      throw new Error("Choose a different name for this Telegram connection.");
    }
    const legacyToken = previous === undefined ? this.resolveTelegramBotTokenSync() : undefined;
    const legacy = this.readMessagingSettings().telegram;
    if (previous === undefined && (readEnvString(this.env, TELEGRAM_BOT_TOKEN_ENV)
      || readEnvString(this.env, "TELEGRAM_BOT_TOKEN") || legacy.authorizedUserIds.source === "env"
      || legacy.authorizedSupergroups.source === "env")) {
      throw new Error("Move the existing Telegram credential and access settings from the environment into the profile before adding a connection.");
    }
    if (previous === undefined && !legacyToken && await this.options.secretStore.hasSecret("telegramBotToken")) {
      throw new Error("Unlock the existing Telegram credential before adding a connection.");
    }
    const candidateToken = input.token.trim();
    const candidateAccount = telegramBotAccountId(candidateToken);
    if (!candidateAccount) throw new Error("Enter a valid Telegram bot token.");
    if (previous === undefined && legacyToken && displayName.toLowerCase() === "telegram") {
      throw new Error("Choose a different name for this Telegram connection.");
    }
    return await publishTelegramConnection(existing, {
      id: reserve(`new:${candidateAccount}`, createTelegramConnectionId()),
      displayName, token: candidateToken, enabled: true, legacy: false,
      authorizedUserIds: [], authorizedSupergroupIds: [],
    }, legacyToken ? {
      id: reserve("legacy", createTelegramConnectionId()),
      displayName: "Telegram", token: legacyToken, enabled: legacy.enabled.value, legacy: true,
      authorizedUserIds: legacy.authorizedUserIds.value.map((contact) => contact.id),
      authorizedSupergroupIds: legacy.authorizedSupergroups.value.map((contact) => contact.id),
    } : undefined, {
      verify: async (token) => {
        const accountId = await verify(token);
        return accountId === telegramBotAccountId(token) ? accountId : undefined;
      },
      writeSecret: async (name, token) => {
        await this.options.secretStore.setSecret(name, token);
        if (this.options.secretStore.getSecretSync?.(name) !== token) {
          throw new Error("The Telegram credential could not be saved in encrypted storage.");
        }
      },
      publish: async (connections) => {
        this.configStore.reloadFromDisk("watch");
        if (this.readMessagingConfig().telegram?.invalidConnections
          || JSON.stringify(this.readConfiguredTelegramConnections()) !== JSON.stringify(previous)
          || (previous === undefined && this.resolveTelegramBotTokenSync() !== legacyToken)) {
          throw new Error("Telegram settings changed during setup. Try saving again.");
        }
        await this.writeConfigPatchTargeted({ messaging: { telegram: { connections } } });
      },
    });
  }

  readTelegramPairingGrants(botToken: string | undefined): DesktopTelegramPairingGrants | undefined {
    const accountId = telegramBotAccountId(botToken);
    return accountId ? this.options.telegramPairingStorage?.readTelegramGrants(accountId) : undefined;
  }

  dismissTelegramPairingGrantWarning(accountId: string, actorId: string): void {
    this.options.telegramPairingStorage?.dismissTelegramGrantWarning(accountId, actorId);
  }

  resolveDiscordBotTokenSync(): string | undefined {
    return this.resolveSecretSync("discordBotToken", DISCORD_BOT_TOKEN_ENV);
  }

  resolveMattermostBotTokenSync(): string | undefined {
    return this.resolveSecretSync(
      "mattermostBotToken",
      MATTERMOST_BOT_TOKEN_ENV,
    );
  }

  resolveMattermostHmacSecretSync(): string | undefined {
    return this.resolveSecretSync(
      "mattermostHmacSecret",
      MATTERMOST_CALLBACK_HMAC_SECRET_ENV,
    );
  }

  resolveMattermostServerUrlSync(): string | undefined {
    return (
      readEnvString(this.env, MATTERMOST_SERVER_URL_ENV)
      ?? this.readMessagingConfig().mattermost?.serverUrl
      ?? undefined
    );
  }

  resolveSlackBotTokenSync(): string | undefined {
    return this.resolveSecretSync("slackBotToken", SLACK_BOT_TOKEN_ENV);
  }

  resolveSlackAppTokenSync(): string | undefined {
    return this.resolveSecretSync("slackAppToken", SLACK_APP_TOKEN_ENV);
  }

  resolveSlackSigningSecretSync(): string | undefined {
    return this.resolveSecretSync("slackSigningSecret", SLACK_SIGNING_SECRET_ENV);
  }

  resolveFeishuAppIdSync(): string | undefined {
    return this.resolveSecretSync("feishuAppId", FEISHU_APP_ID_ENV);
  }

  resolveFeishuAppSecretSync(): string | undefined {
    return this.resolveSecretSync("feishuAppSecret", FEISHU_APP_SECRET_ENV);
  }

  resolveFeishuEncryptKeySync(): string | undefined {
    return this.resolveSecretSync("feishuEncryptKey", FEISHU_ENCRYPT_KEY_ENV);
  }

  resolveFeishuVerificationTokenSync(): string | undefined {
    return this.resolveSecretSync(
      "feishuVerificationToken",
      FEISHU_VERIFICATION_TOKEN_ENV,
    );
  }

  resolveFeishuTenantUrlSync(): string | undefined {
    const config = this.readMessagingConfig().feishu;
    const tenantRegion = this.resolveFeishuTenantRegion(config?.tenantRegion).value;
    const configTenantUrl =
      config?.tenantUrl === FEISHU_DEFAULT_TENANT_URL ||
        config?.tenantUrl === LARK_DEFAULT_TENANT_URL
        ? undefined
        : config?.tenantUrl;
    return (
      readEnvString(this.env, FEISHU_TENANT_URL_ENV)
      ?? configTenantUrl
      ?? feishuTenantUrlForRegion(tenantRegion)
    );
  }

  resolveLineChannelAccessTokenSync(): string | undefined {
    return this.resolveSecretSync(
      "lineChannelAccessToken",
      LINE_CHANNEL_ACCESS_TOKEN_ENV,
    );
  }

  resolveLineChannelSecretSync(): string | undefined {
    return this.resolveSecretSync("lineChannelSecret", LINE_CHANNEL_SECRET_ENV);
  }

  resolveCodexCommandPreference(): string | undefined {
    return this.resolveCodexCommandPreferenceFromConfig({
      models: this.readModelsConfig(),
    });
  }

  /** Codex home pinned when this process started; config changes need restart. */
  resolveStartupCodexHome(): string | undefined {
    return this.startupCodexHome;
  }

  /**
   * Runs the startup probes. It returns no projection: building one decodes
   * every application icon, which a boot that no surface reads must not do.
   * A surface reads the projection itself once `onStartupDiscoveryResult`
   * says a leg landed.
   */
  async refreshStartupDiscovery(
    permit: ProviderDiscoveryPermit,
  ): Promise<void> {
    assertProviderDiscoveryPermit(permit, ["startup"]);
    if (this.commandDiscoveryLifetime.signal.aborted) return;
    const startedAt = performance.now();
    // Keep startup timings at info level without logging probe results or
    // settings values. Failures still flow to the existing allSettled boundary.
    const measure = async <T>(stage: string, run: () => Promise<T>): Promise<T> => {
      const stageStartedAt = performance.now();
      let outcome = "rejected";
      try {
        const result = await run();
        outcome = "fulfilled";
        return result;
      } finally {
        settingsLog.info("startup settings discovery stage completed", {
          stage,
          outcome,
          durationMs: Math.round(performance.now() - stageStartedAt),
        });
      }
    };
    if (!this.startupDiscoveryAttempted) {
      this.startupDiscoveryAttempted = true;
      const cached = this.readSelectedCodexCommand();
      if (cached) {
        try {
          if (!path.isAbsolute(cached.command) || !statSync(cached.command).isFile()) {
            throw new Error("Cached executable is missing");
          }
          accessSync(cached.command, process.platform === "win32" ? constants.F_OK : constants.X_OK);
          const generation = this.sessionCodexSelectionGeneration;
          // Withhold the persisted selection until validation AND retention
          // finish. Neither failure may poison subsequent discovery attempts.
          this.rejectedStartupCachedCommand = true;
          this.sessionCodexRetention = Promise.resolve()
            .then(async () => {
              if (this.commandDiscoveryLifetime.signal.aborted) return;
              const channel = this.resolveManagedCodexEnabled()
                ? this.resolveManagedCodexBuildChannel()
                : undefined;
              if (this.options.retainCachedCodexCommand) {
                await this.options.retainCachedCodexCommand(cached.command, channel);
              } else {
                await retainManagedCodexCommand(cached.command, { channel });
              }
            })
            .then(() => {
              if (this.commandDiscoveryLifetime.signal.aborted
                || generation !== this.sessionCodexSelectionGeneration) return;
              this.sessionCodexCommand = cached;
              this.rejectedStartupCachedCommand = false;
              settingsLog.info("startup Codex selection reused", { source: cached.source });
            })
            .catch(() => {
              settingsLog.warn("startup Codex cached selection rejected; falling back to discovery");
            });
        } catch {
          this.rejectedStartupCachedCommand = true;
        }
      }
      const applications = this.configStore.read("applications");
      const configuredGhCommand = applications.gh?.path;
      // The projection settles the forge legs before reading, and the Codex
      // leg's durable write announces itself through the config store. The
      // other two are read as whatever has landed, so each has to say when
      // it lands: without this, a Settings pane read before git finished
      // probing reported no git at all until the operator pressed Re-check.
      const announce = async (landed: Promise<unknown>): Promise<void> => {
        await landed;
        this.options.onStartupDiscoveryResult?.();
      };
      this.startupDiscoveryPromise = Promise.allSettled([
        measure("codex", () => this.runCodexDiscovery(permit)),
        measure("gh", () => this.discoverGhCommandsCached(configuredGhCommand)),
        measure("glab", () => this.discoverGlabCommandsCached(applications.glab?.path)),
        announce(measure("git", () => this.discoverGitCommandsCached(applications.git?.path))),
        announce(measure("desktop-applications", () => this.discoverDesktopApplicationsCached())),
      ]).then(() => undefined).finally(() => {
        this.startupDiscoveryPromise = undefined;
      });
    }
    await this.startupDiscoveryPromise;
    settingsLog.info("startup settings discovery completed", {
      durationMs: Math.round(performance.now() - startedAt),
    });
  }

  /**
   * Re-probes git candidates and returns the refreshed projection.
   *
   * Needed for two reasons the memoized startup probe cannot serve: the
   * "Re-check" button (which previously only re-read the projection, so
   * it re-rendered the same memoized snapshot), and a change to the
   * configured path, which has to re-run selection before the pane can
   * show which git is now live.
   */
  async refreshGitDiscovery(): Promise<DesktopSettingsSnapshot> {
    this.gitDiscoveryCache = undefined;
    await this.discoverGitCommandsCached(
      this.configStore.read("applications").git?.path,
    );
    return await this.readSettingsProjection();
  }

  /** Verify the updated path. Only a confirmed deletion releases the session pin. */
  async refreshCodexUpdateVersion(
    command: string,
    permit: ProviderDiscoveryPermit,
  ): Promise<string | undefined> {
    assertProviderDiscoveryPermit(permit, ["settings-user-action"]);
    await this.sessionCodexRetention;
    await this.codexDiscoveryPromise?.catch(() => undefined);
    const selected = this.readSelectedCodexCommand();
    if (selected?.command !== command) return;
    this.sessionCodexCommand ??= selected;

    const generation = this.sessionCodexSelectionGeneration;
    const signal = this.commandDiscoveryLifetime.signal;
    const selectionChanged = () => signal.aborted || generation !== this.sessionCodexSelectionGeneration;
    return await this.commandDiscoveryLifetime.run(async () => {
      const env = await this.resolveCodexSpawnEnvAsync();
      if (selectionChanged()) return;
      const { outcome, version } = await readCommandVersion({
        command,
        env,
        parseVersion: (output) => output.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/u)?.[1],
      });
      if (selectionChanged()) return;
      if (outcome === "ok" && version) {
        const changed = this.sessionCodexCommand?.version !== version;
        if (changed) this.codexDiscoveryCoordinator.invalidate();
        this.noteRunningCodexVersion(command, version);
        this.configStore.recordCodexVersion(command, version, changed);
        return version;
      }

      // Spawn can report ENOENT for a missing interpreter, and on Windows a
      // missing shim can instead return a nonzero exit. Check the path itself.
      const hasPath = command.includes("/") || (path.sep === "\\" && command.includes("\\"));
      const missing = hasPath && await realpath(command).then(
        () => false,
        (error: NodeJS.ErrnoException) => error.code === "ENOENT" || error.code === "ENOTDIR",
      );
      if (selectionChanged()) return;
      if (missing) {
        this.sessionCodexSelectionGeneration += 1;
        this.sessionCodexCommand = undefined;
        this.rejectedStartupCachedCommand = true;
        this.codexDiscoveryCoordinator.invalidate();
        await this.runCodexDiscovery(permit);
        throw new Error("The Codex executable was removed during the update.");
      }
      throw new Error(outcome === "timed_out"
        ? "Checking the installed Codex version timed out."
        : "PwrAgent could not verify the installed Codex version.");
    }, undefined);
  }

  async refreshCodexDiscovery(
    permit: ProviderDiscoveryPermit,
    options: { installOpenAiCodex?: boolean } = {},
  ): Promise<DesktopSettingsSnapshot> {
    assertProviderDiscoveryPermit(permit, [
      "settings-user-action",
      "setup-user-action",
    ]);
    if (options.installOpenAiCodex) {
      // The operator asked for OpenAI's Codex. Install or update it before
      // discovery runs, so the discovery below can select it; a failure
      // reaches the caller instead of a selection that silently lacks it.
      if (!this.options.ensureOpenAiCodexRuntime) {
        throw new Error("PwrAgent can't install Codex on this computer.");
      }
      const installed = await this.options.ensureOpenAiCodexRuntime({ checkMode: "force" });
      if (!installed) throw new Error("PwrAgent couldn't install Codex.");
    }
    // Explicit Settings/setup discovery retains its existing opt-in switch
    // behavior; only automatic background startup discovery is pinned.
    this.sessionCodexSelectionGeneration += 1;
    this.sessionCodexCommand = undefined;
    await this.runCodexDiscovery(permit);
    return await this.readSettingsProjection();
  }

  private runCodexDiscovery(
    permit: ProviderDiscoveryPermit,
    installedUpdate?: ManagedCodexRuntime,
  ): Promise<void> {
    assertProviderDiscoveryPermit(permit);
    return this.commandDiscoveryLifetime.run(
      () => this.runAdmittedCodexDiscovery(permit, installedUpdate),
      undefined,
    );
  }

  private async runAdmittedCodexDiscovery(
    permit: ProviderDiscoveryPermit,
    installedUpdate?: ManagedCodexRuntime,
  ): Promise<void> {
    assertProviderDiscoveryPermit(permit);
    let releaseCommandSelection!: () => void;
    const commandSelection = new Promise<void>((resolve) => {
      releaseCommandSelection = resolve;
    });
    const attempt = this.runCodexDiscoveryAttempt(permit, releaseCommandSelection, installedUpdate).finally(() => {
      // Settled marks the attempt, not its outcome. A discovery that ran and
      // found nothing is a real answer that surfaces must be free to act on;
      // only a discovery that has not run yet leaves them without one.
      this.codexDiscoverySettled = true;
      if (this.codexDiscoveryPromise === attempt) {
        this.codexDiscoveryPromise = undefined;
        this.codexCommandSelectionPromise = undefined;
      }
    });
    this.codexDiscoveryPromise = attempt;
    this.codexCommandSelectionPromise = Promise.race([commandSelection, attempt]);
    // Discovery's caller reports failures even if no executable consumer
    // awaits this signal. Keep its rejection observable by waiting consumers.
    void this.codexCommandSelectionPromise.catch(() => undefined);
    await attempt;
  }

  private async runCodexDiscoveryAttempt(
    permit: ProviderDiscoveryPermit,
    releaseCommandSelection: () => void,
    installedUpdate?: ManagedCodexRuntime,
  ): Promise<void> {
    const selectionGeneration = this.sessionCodexSelectionGeneration;
    await this.sessionCodexRetention;
    const signal = this.commandDiscoveryLifetime.signal;
    const selectionChanged = () =>
      signal.aborted || selectionGeneration !== this.sessionCodexSelectionGeneration;
    if (selectionChanged()) return;
    this.hostSpawnEnvHydratedAt = undefined;
    const config = this.readConfig().config;
    const checkMode = permit.intent === "startup" ? "ttl" : "force";
    const previousManagedCommand =
      this.sessionCodexCommand?.command
      ?? this.managedCodexRuntime?.command
      ?? this.configStore.read("providers").codex.lastKnownGood?.selectedCommand;
    const managedStartedAt = performance.now();
    try {
      const runtime = installedUpdate ?? await this.resolveManagedCodexRuntime(
        config,
        checkMode,
        checkMode === "ttl" ? async (updated) => {
          // Let the original executable probes finish recording the cache
          // before the verified update starts a new selection.
          await this.codexDiscoveryPromise?.catch(() => undefined);
          if (selectionChanged() || !this.resolveManagedCodexEnabled()
            || this.resolveManagedCodexBuildChannel() !== (
              config.models?.codex?.managedBuildChannel ?? MANAGED_CODEX_BUILD_CHANNEL_DEFAULT
            )) return;
          if (updated.command === this.managedCodexRuntime?.command) {
            this.managedCodexRuntime = updated;
            this.options.onStartupDiscoveryResult?.();
            return;
          }
          await this.runCodexDiscovery(permit, updated);
        } : undefined,
      );
      if (selectionChanged()) return;
      this.managedCodexRuntime = runtime;
      this.managedCodexError = undefined;
    } catch (error) {
      if (selectionChanged()) return;
      this.managedCodexError = error instanceof Error
        ? error.message
        : String(error);
    } finally {
      settingsLog.info("Codex discovery managed runtime completed", {
        checkMode,
        durationMs: Math.round(performance.now() - managedStartedAt),
        available: Boolean(this.managedCodexRuntime),
        failed: Boolean(this.managedCodexError),
      });
    }
    if (selectionChanged()) return;
    if (this.managedCodexRuntime) {
      // Release callers already awaiting selection before a listener closes
      // their client. close() drains initialization, which would otherwise
      // await this discovery while discovery awaited the listener's close().
      releaseCommandSelection();
    }
    if (
      this.managedCodexRuntime
      && this.resolveManagedCodexEnabled()
      && this.managedCodexRuntime.command !== previousManagedCommand
    ) {
      // A retained startup executable can launch promptly. Once the managed
      // build is verified, the next generation must resolve the new command.
      this.sessionCodexCommand = undefined;
      this.managedCodexRuntimeSwitchPending = true;
      await this.publishManagedCodexSelectionChange({
        enabled: true,
        reason: "update",
        runtime: this.managedCodexRuntime,
      });
    }
    if (selectionChanged()) return;
    const configuredCommand = this.resolveActiveCodexCommand(config);
    const executableStartedAt = performance.now();
    const discovery = await this.codexDiscoveryCoordinator.discover(
      configuredCommand,
      {
        allowStaleSuccess: permit.intent === "startup",
        force: permit.intent !== "startup",
        signal,
      },
    );
    if (selectionChanged()) return;
    settingsLog.info("Codex discovery executable probes completed", {
      durationMs: Math.round(performance.now() - executableStartedAt),
      candidateCount: discovery.candidates.length,
    });
    const effective = await this.applyInstalledOpenAiCodex(discovery);
    if (selectionChanged()) return;
    const profilesStartedAt = performance.now();
    this.codexProfiles = normalizeCodexProfilesSnapshot(
      discoverCodexAuthProfiles({
        configuredProfile: config.models?.codex?.profile,
        env: this.env,
      }),
    );
    const selected = effective.candidates.find((candidate) => candidate.selected);
    this.configStore.recordProviderDiscovery("codex", {
      candidates: effective.candidates.map((candidate) => ({
        command: candidate.command,
        source: candidate.source,
        ...(candidate.version ? { version: candidate.version } : {}),
        ...(candidate.failureReason || candidate.versionFailureReason
          ? {
              failureReason:
                candidate.failureReason ?? candidate.versionFailureReason,
            }
          : {}),
      })),
      ...(effective.error ? { error: effective.error } : {}),
      ...(effective.selectedCommand
        ? { selectedCommand: effective.selectedCommand }
        : {}),
      ...(selected?.version ? { selectedVersion: selected.version } : {}),
    });
    if (effective.selectedCommand) this.rejectedStartupCachedCommand = false;
    settingsLog.info("Codex discovery profile snapshot completed", {
      durationMs: Math.round(performance.now() - profilesStartedAt),
    });
  }

  /**
   * Discovery's answer with the PwrAgent-installed OpenAI Codex filling in when
   * no user-installed Codex works. Only an install discovery actually selects
   * is marked in use and checked for updates: one a working PATH Codex
   * outranks stays on disk untouched rather than downloading releases nobody
   * runs.
   */
  private async applyInstalledOpenAiCodex(
    discovery: DesktopCodexDiscoverySnapshot,
  ): Promise<DesktopCodexDiscoverySnapshot> {
    const ensure = this.options.ensureOpenAiCodexRuntime;
    if (!ensure) return discovery;
    try {
      const installed = await ensure({ checkMode: "read" });
      const effective = applyOpenAiCodexFallback(discovery, installed);
      if (!installed || effective.selectedCommand !== installed.command) {
        this.openAiCodexRuntime = undefined;
        return effective;
      }
      // Marks this version in use, prunes the others, and starts the daily
      // update check. The selection stays on this version for the session.
      this.openAiCodexRuntime = await ensure({ checkMode: "ttl" }) ?? installed;
      return applyOpenAiCodexFallback(discovery, this.openAiCodexRuntime);
    } catch (error) {
      settingsLog.warn("OpenAI Codex install could not be read", {
        error: error instanceof Error ? error.message : String(error),
      });
      this.openAiCodexRuntime = undefined;
      return discovery;
    }
  }

  async resolveCodexCommand(): Promise<ResolvedCodexCommandCandidate> {
    await this.sessionCodexRetention;
    // Nothing a write's own discovery awaits resolves a command, so this
    // cannot wait on itself.
    while (this.codexSelectionWrite) await this.codexSelectionWrite;
    const resolved = this.readSelectedCodexCommand();
    if (resolved) {
      this.sessionCodexCommand ??= resolved;
      return this.sessionCodexCommand;
    }
    // A Codex discovery is already running and is the authority for this
    // profile's selection. Waiting for the answer in flight is not a retry:
    // the durable last-known-good read above is an optimization that is
    // legitimately empty on a cold profile, after a provider fingerprint
    // change, and for the whole window between process start and the first
    // published discovery. Background callers that land inside that window —
    // archived binding cleanup is the routine one — were otherwise told to
    // "Refresh Codex in Settings" about a Codex that was seconds from
    // resolving normally.
    //
    // Wait only for executable readiness. Managed discovery releases this
    // before notifying runtime owners, whose close() drains clients already
    // initializing through this resolver. Awaiting all of discovery here
    // would make those clients and the selection-change listener deadlock.
    // Without a managed runtime, the full Codex discovery supplies the result.
    // Unrelated gh, git, and application probes never hold a Codex spawn open.
    const commandSelection = this.codexCommandSelectionPromise;
    if (commandSelection) {
      await commandSelection;
      const discovered = this.readSelectedCodexCommand();
      if (discovered) {
        this.sessionCodexCommand ??= discovered;
        return this.sessionCodexCommand;
      }
    }
    throw new Error(
      "Codex discovery has not selected an executable. Select Check again under Setup in Settings → Codex.",
    );
  }

  /**
   * The currently selected Codex executable and version, without probing.
   */
  readSelectedCodexSelection(): { command?: string; version?: string } {
    const selected = this.readSelectedCodexCommand();
    return selected
      ? {
          command: selected.command,
          ...(selected.version ? { version: selected.version } : {}),
        }
      : {};
  }

  /**
   * The currently selected Codex executable, or `undefined` when no discovery
   * has published one yet. Never probes the machine.
   */
  private readSelectedCodexCommand():
    | ResolvedCodexCommandCandidate
    | undefined {
    if (this.sessionCodexCommand) return this.sessionCodexCommand;
    const managedRuntime = this.managedCodexRuntime;
    if (managedRuntime) {
      return {
        command: managedRuntime.command,
        source: "config",
        version: managedRuntime.metadata.version,
      };
    }
    const configuredCommand = this.resolveCodexCommandPreference();
    const observed = this.codexDiscoveryCoordinator.peek?.(configuredCommand)
      ?? (this.rejectedStartupCachedCommand ? undefined
        : codexDiscoveryFromProvider(this.configStore.read("providers").codex));
    const cached = observed
      && applyOpenAiCodexFallback(observed, this.openAiCodexRuntime);
    const selected = cached?.candidates.find((candidate) => candidate.selected);
    if (
      !selected
      || (
        this.options.ensureManagedCodexRuntime
        && this.resolveManagedCodexEnabled()
        && !this.codexDiscoverySettled
        && managedCodexTagForCommand(selected.command) === undefined
      )
      || (
        !this.resolveManagedCodexEnabled()
        && managedCodexTagForCommand(selected.command) !== undefined
        && selected.command !== configuredCommand
      )
    ) {
      // An ordinary cached executable cannot serve a startup that wants the
      // managed build: pinning it would suppress the managed selection change
      // for this whole process. Wait for discovery; if installation fails,
      // its settled result can still select the ordinary fail-open fallback.
      // Conversely, a cached managed build cannot survive being switched off.
      // Explicit operator paths still win when managed builds are off.
      return undefined;
    }
    return {
      command: selected.command,
      source: selected.source,
      ...(selected.version ? { version: selected.version } : {}),
    };
  }

  /**
   * The Codex this process runs was replaced in place (a package manager
   * repointed or rewrote the same command). Update the retained selection with
   * the version reported by the CLI probe or a new app server generation.
   * Never probes the machine.
   */
  noteRunningCodexVersion(command: string, version: string): void {
    const session = this.sessionCodexCommand;
    if (!session || session.command !== command || session.version === version) return;
    settingsLog.info("retained Codex version changed", {
      source: session.source,
      ...(session.version ? { previousVersion: session.version } : {}),
      version,
    });
    this.sessionCodexCommand = { ...session, version };
  }

  /** A retained executable can serve this process while discovery checks the next launch. */
  isCodexDiscoveryPending(): boolean {
    if (this.sessionCodexCommand) return false;
    return this.codexDiscoveryPromise !== undefined
      || !this.codexDiscoverySettled;
  }

  /**
   * Record that no startup Codex discovery is coming in this process, so
   * surfaces stop waiting for one.
   *
   * A bootstrap or onboarding-incomplete boot never requests startup
   * discovery, and nothing re-requests it when the wizard completes in the
   * same process. Without this, `isCodexDiscoveryPending()` would stay true
   * for the life of that process and every consumer would wait forever for an
   * answer that was never scheduled.
   */
  markStartupCodexDiscoverySkipped(): void {
    if (this.codexDiscoveryPromise) {
      return;
    }
    this.codexDiscoverySettled = true;
  }

  /**
   * Commands whose containing directories must lead PATH in a newly opened
   * human-facing integrated terminal. This is intentionally separate from the
   * agent subprocess environments: an operator running `codex mcp login` or a
   * Grok command in PwrAgent should reach the same selected runtime PwrAgent
   * launches for threads.
   */
  resolveIntegratedTerminalCommands(): string[] {
    // Reads the two sections it needs rather than `readConfig()`, which
    // `structuredClone`s every section — this runs on each terminal open. The
    // store hands back its live objects, so `models` is cloned before it
    // leaves; `providerConfigSection` already returns a fresh object built
    // from three primitives, so cloning its input would guard nothing and
    // would copy the projection's candidate and validation history.
    const grok = providerConfigSection(this.configStore.read("providers").grok);
    const grokEnabled = grok.enabled !== false;
    const grokOverride = grokEnabled
      ? this.resolveString(grok.cliPath, ACP_AGENTS_GROK_CLI_PATH_ENV)
        .value
        .trim() || undefined
      : undefined;
    const shouldResolveManagedGrok = grokEnabled && !grokOverride;
    const codexCommand = this.resolveActiveCodexCommand({
      models: structuredClone(this.configStore.read("models")),
    });
    const grokCommand = grokOverride
      ?? (shouldResolveManagedGrok
        ? this.options.resolveActiveManagedGrokCommand?.()
        : undefined);
    const opencode = providerConfigSection(this.configStore.read("providers").opencode);
    const opencodeEnabled = opencode.enabled !== false;
    const opencodeOverride = opencodeEnabled
      ? this.resolveString(opencode.cliPath, ACP_AGENTS_OPENCODE_CLI_PATH_ENV)
        .value
        .trim() || undefined
      : undefined;
    const shouldResolveManagedOpenCode = opencodeEnabled && !opencodeOverride;
    const opencodeCommand = opencodeOverride
      ?? (shouldResolveManagedOpenCode
        ? this.options.resolveActiveManagedOpenCodeCommand?.()
        : undefined);
    const gitCommand = this.resolveGitCommandPreference();
    return [...(gitCommand ? [gitCommand] : this.resolveRuntimeGitCommands()), codexCommand, grokCommand, opencodeCommand].filter(
      (command): command is string => command !== undefined,
    );
  }

  /**
   * Publish already-completed managed Codex selections to runtime owners.
   *
   * This observer is intentionally passive. It must never install, update,
   * probe, or launch Codex. Those operations are admitted only by an explicit
   * startup, Settings, or setup discovery permit.
   */
  watchManagedCodexRuntime(
    listener: (
      change: ManagedCodexSelectionChange,
    ) => Promise<unknown> | unknown,
    _options: { intervalMs?: number } = {},
  ): () => void {
    let enabled = this.resolveManagedCodexEnabled();
    this.managedCodexSelectionListeners.add(listener);
    const onExperimentalChanged = () => {
      const nextEnabled = this.resolveManagedCodexEnabled();
      if (nextEnabled === enabled) return;
      enabled = nextEnabled;
      // Availability changes are explicit operator actions. Drop the startup
      // pin before any listener can reconnect, and fence pending validation.
      this.sessionCodexSelectionGeneration += 1;
      this.sessionCodexCommand = undefined;
      if (enabled) {
        this.managedCodexRuntimeSwitchPending = true;
      } else {
        this.abortManagedCodexUpdate();
        this.managedCodexRuntimeSwitchPending = false;
        this.managedCodexRuntime = undefined;
      }
      void this.publishManagedCodexSelectionChange({
        enabled,
        reason: "availability",
        ...(enabled && this.managedCodexRuntime
          ? { runtime: this.managedCodexRuntime }
          : {}),
      });
    };
    const unsubscribe = this.configStore.subscribe(
      ["experimental", "models"],
      onExperimentalChanged,
    );

    return () => {
      this.managedCodexSelectionListeners.delete(listener);
      unsubscribe();
    };
  }

  private async publishManagedCodexSelectionChange(
    change: ManagedCodexSelectionChange,
  ): Promise<void> {
    const attempt = Promise.all(
      [...this.managedCodexSelectionListeners].map(async (listener) => {
        try {
          await listener(change);
        } catch (error) {
          getMainLogger("pwragent:managed-codex").warn(
            "managed-codex-selection-change-failed",
            { error: error instanceof Error ? error.message : String(error) },
          );
        }
      }),
    ).then(() => undefined);
    this.managedCodexRuntimeSwitchAttempt = attempt;
    await attempt;
  }

  requiresManagedTokenMiserActivation(): boolean {
    return Boolean(
      this.options.ensureManagedCodexRuntime
      && this.resolveTokenMiserEnabled(),
    );
  }

  markManagedCodexRuntimeSwitchComplete(): void {
    this.managedCodexRuntimeSwitchPending = false;
    this.options.onManagedCodexRuntimeSwitchComplete?.();
  }

  resolveProviderModelDefaults() {
    return this.readModelsConfig().providerDefaults ?? {};
  }

  resolveProviderThreadModelMigrations() {
    return this.readModelsConfig().providerThreadMigrations ?? {};
  }

  resolveHelperModelSettings(): DesktopHelperModelSettings {
    return this.readModelsConfig().helperModels ?? { helpers: {} };
  }

  resolveTaskMonitorModels(): Record<string, DesktopTaskMonitorModelChoice> {
    return this.readModelsConfig().taskMonitorModels ?? {};
  }

  /** Saved `[[models.auto_compaction]]` rules, defaults excluded. */
  resolveAutoCompactionRules(): readonly DesktopAutoCompactionRule[] {
    return this.readModelsConfig().autoCompaction ?? EMPTY_AUTO_COMPACTION_RULES;
  }

  /** Saved `[models] provider_automation_default`, normalized to a valid mode. */
  resolveProviderAutomationGlobalDefault(): ProviderAutomationGlobalDefaultMode {
    return resolveProviderAutomationGlobalDefault(this.readModelsConfig());
  }

  /** Saved `[[models.provider_automation_policies]]` entries, keyed by backend id. */
  resolveProviderAutomationPolicies(): ProviderAutomationPolicyTable {
    return (
      this.readModelsConfig().providerAutomationPolicies
      ?? EMPTY_PROVIDER_AUTOMATION_POLICIES
    );
  }

  private buildProviderAutomationStatuses(
    policies: ProviderAutomationPolicyTable | undefined,
    globalDefault?: ProviderAutomationGlobalDefaultMode,
  ): Record<string, DesktopProviderAutomationStatus> {
    const normalizedDefault = normalizeProviderAutomationGlobalDefault(
      globalDefault,
    );
    const normalized = normalizeProviderAutomationPolicies(policies);
    const knownProviders: AppServerBackendKind[] = [
      "codex",
      "claude",
      "acp:antigravity",
      "acp:gemini",
      "acp:grok",
      "acp:kimi",
      "acp:opencode",
      "acp:qwen",
    ];
    const providers = new Set<AppServerBackendKind>(knownProviders);
    for (const entry of Object.values(normalized)) {
      providers.add(entry.provider);
    }
    const statuses: Record<string, DesktopProviderAutomationStatus> = {};
    for (const provider of providers) {
      statuses[provider] = buildProviderAutomationStatus({
        provider,
        globalDefault: normalizedDefault,
        policies: normalized,
        conditionalRule: getProviderAutomationConditionalRule(provider),
        concurrencyStatus: resolveDesktopProviderConcurrencyStatus(
          provider,
          normalized,
        ),
      });
    }
    return statuses;
  }

  resolveUsageAccountGroups(): Record<string, string> {
    return this.readModelsConfig().usageAccountGroups ?? {};
  }

  resolveDecisionModelSettings(): DesktopDecisionModelSettings {
    return this.readModelsConfig().decisionModels ?? {};
  }

  /** Whether OpenAI Decisions is on, and its dashboard ids. Not secrets. */
  resolveOpenAIDecisionsSettings(apiKeyId?: string): { enabled?: boolean; organizationId?: string; projectId?: string; apiKeyId?: string } {
    const raw = this.readModelsConfig().openaiDecisions ?? {};
    const bound = this.findEligibleBoundKeyRecord("openai_decisions", apiKeyId ?? raw.apiKeyId);
    return {
      ...raw,
      ...(apiKeyId ? { apiKeyId } : {}),
      ...(raw.organizationId ? {} : bound?.organizationId ? { organizationId: bound.organizationId } : {}),
      ...(raw.projectId ? {} : bound?.projectId ? { projectId: bound.projectId } : {}),
    };
  }

  /**
   * Ordered OpenAI Decisions key resolution with source attribution:
   * (1) env override -> (2) bound `openai_decisions.api_key_id` validated against
   * `[[api_keys.keys]]` & `allowed_features` -> (3) legacy `openaiDecisionsApiKey`.
   */
  async resolveOpenAIDecisionsApiKeyWithSource(): Promise<{
    value?: string;
    source: "env" | "vault" | "legacy" | "none";
    apiKeyId?: string;
  }> {
    const fromEnv = readEnvString(this.env, OPENAI_DECISIONS_API_KEY_ENV);
    if (fromEnv) return { value: fromEnv, source: "env" };
    const keyId = this.readModelsConfig().openaiDecisions?.apiKeyId;
    const bound = await this.resolveBoundApiKey("openai_decisions", keyId);
    if (bound && keyId) return { value: bound, source: "vault", apiKeyId: keyId };
    const legacy = await this.options.secretStore.getSecret("openaiDecisionsApiKey");
    if (legacy) return { value: legacy, source: "legacy" };
    return { source: "none" };
  }

  async resolveOpenAIDecisionsApiKey(): Promise<string | undefined> {
    return (await this.resolveOpenAIDecisionsApiKeyWithSource()).value;
  }

  /**
   * Ordered Audio Transcription key resolution with source attribution:
   * (1) bound `models.audio_transcription_api_key_id` -> (2) legacy `openaiTranscriptionApiKey`.
   */
  async resolveOpenAITranscriptionApiKeyWithSource(): Promise<{
    value?: string;
    source: "vault" | "legacy" | "none";
    apiKeyId?: string;
  }> {
    const keyId = this.readModelsConfig().audioTranscriptionApiKeyId;
    const bound = await this.resolveBoundApiKey("audio_transcription", keyId);
    if (bound && keyId) return { value: bound, source: "vault", apiKeyId: keyId };
    const legacy = await this.options.secretStore.getSecret("openaiTranscriptionApiKey");
    if (legacy) return { value: legacy, source: "legacy" };
    return { source: "none" };
  }

  async resolveOpenAITranscriptionApiKey(): Promise<string | undefined> {
    return (await this.resolveOpenAITranscriptionApiKeyWithSource()).value;
  }

  /** Whether an OpenAI Decisions key is set, from env, named vault, or legacy slot. Never decrypts. */
  async hasOpenAIDecisionsApiKey(): Promise<boolean> {
    if (readEnvString(this.env, OPENAI_DECISIONS_API_KEY_ENV)) return true;
    const keyId = this.readModelsConfig().openaiDecisions?.apiKeyId;
    if (await this.hasBoundApiKey("openai_decisions", keyId)) return true;
    return await this.options.secretStore.hasSecret("openaiDecisionsApiKey").catch(() => false);
  }

  /** Whether a local or Jev decision key is saved (named vault or legacy slot). Never decrypts. */
  async hasDecisionApiKey(provider: DecisionProviderId): Promise<boolean> {
    const decision = this.readModelsConfig().decisionModels;
    const feature: ApiKeyFeatureId = provider === "local" ? "decision_local" : "decision_jev";
    const keyId = provider === "local" ? decision?.local?.apiKeyId : decision?.jev?.apiKeyId;
    const endpoint = provider === "local"
      ? decision?.local?.endpoint ?? DECISION_LOCAL_DEFAULT_ENDPOINT
      : undefined;
    if (await this.hasBoundApiKey(feature, keyId, endpoint)) return true;
    return await this.options.secretStore
      .hasSecret(provider === "local" ? "decisionLocalApiKey" : "typesafeJevApiKey")
      .catch(() => false);
  }

  async resolveDecisionApiKeyWithSource(provider: DecisionProviderId): Promise<{
    value?: string;
    source: "vault" | "legacy" | "none";
    apiKeyId?: string;
  }> {
    const decision = this.readModelsConfig().decisionModels;
    const feature: ApiKeyFeatureId = provider === "local" ? "decision_local" : "decision_jev";
    const keyId = provider === "local" ? decision?.local?.apiKeyId : decision?.jev?.apiKeyId;
    const endpoint = provider === "local"
      ? decision?.local?.endpoint ?? DECISION_LOCAL_DEFAULT_ENDPOINT
      : undefined;
    const bound = await this.resolveBoundApiKey(feature, keyId, endpoint);
    if (bound && keyId) return { value: bound, source: "vault", apiKeyId: keyId };
    const legacy = await this.options.secretStore.getSecret(
      provider === "local" ? "decisionLocalApiKey" : "typesafeJevApiKey",
    );
    if (legacy) return { value: legacy, source: "legacy" };
    return { source: "none" };
  }

  async resolveDecisionApiKey(provider: DecisionProviderId): Promise<string | undefined> {
    return (await this.resolveDecisionApiKeyWithSource(provider)).value;
  }

  resolveCodexConfigOverrides(): string[] {
    const status = this.configStore.fileStatus();
    if (status.kind === "invalid" && status.serving === "defaults") {
      throw new Error("Cannot launch Codex with invalid profile configuration and no last-known-good settings.");
    }
    return [...(this.readModelsConfig().codex?.configOverrides ?? [])];
  }

  resolveCodexModelProviders(): CodexModelProviderSettings[] {
    return [...(this.readModelsConfig().codex?.providers ?? [])];
  }

  /** A backend's saved environment rows and custom models. Vault rows hold key ids only. */
  readProviderEnvOverlay(backend: string): ProviderEnvOverlay | undefined {
    return this.readModelsConfig().providerEnvOverlays?.[backend];
  }

  /** A backend's environment with its vault keys read, for launching its process. */
  async resolveProviderEnvOverlay(backend: string): Promise<ProviderEnvOverlayResolution> {
    return await resolveProviderEnvOverlay(backend, {
      readOverlay: (id) => this.readProviderEnvOverlay(id),
      readApiKeyRecords: () => this.readApiKeyRecords(),
      readSecret: async (id) => await this.options.secretStore.getSecret(apiKeySecretName(id)),
    });
  }

  /**
   * The rows a Settings check of the agent applies: all of them, or none
   * when a vault key cannot be used, so the check reaches the same endpoint
   * and account as the agent's turns.
   */
  async resolveCheckProviderEnvOverlay(backend: string): Promise<ResolvedProviderEnvOverlay | undefined> {
    return wholeProviderEnvOverlay(await this.resolveProviderEnvOverlay(backend), (problems) => {
      settingsLog.warn("provider_env_rows_skipped_for_check", { backend, problems });
    });
  }

  /** Changes whenever a backend's launch environment would; holds no secret. */
  providerEnvOverlayRevision(backend: string): string | undefined {
    return providerEnvOverlayRevision(this.readProviderEnvOverlay(backend), this.readApiKeyRecords());
  }

  /** Legacy Codex provider keys stored in the single JSON map slot. */
  private async readLegacyCodexModelProviderKeys(): Promise<Record<string, string>> {
    try {
      const keys = parseCodexModelProviderKeys(
        await this.options.secretStore.getSecret("codexModelProviderKeys"),
      );
      this.codexModelProviderKeyIds = new Set(Object.keys(keys));
      return keys;
    } catch {
      return {};
    }
  }

  /**
   * Stored provider API keys, keyed by provider id. Main process only.
   * Ordered fallback per provider: bound `api_key_id` -> legacy `codexModelProviderKeys[id]`.
   */
  async resolveCodexModelProviderKeys(): Promise<Record<string, string>> {
    const legacy = await this.readLegacyCodexModelProviderKeys();
    const resolved: Record<string, string> = { ...legacy };
    const providers = this.resolveCodexModelProviders();
    for (const provider of providers) {
      if (provider.managedByGateway) delete resolved[provider.id];
    }
    if (!providers.some((provider) => provider.apiKeyId)) {
      return resolved;
    }
    const recordsById = new Map(this.readApiKeyRecords().map((record) => [record.id, record]));
    const decryptedById = new Map<string, string | undefined>();
    for (const provider of providers) {
      if (!provider.apiKeyId || provider.managedByGateway) continue;
      const record = recordsById.get(provider.apiKeyId);
      if (!record || !evaluateApiKeyEligibility(record, "codex_model_provider", provider.baseUrl).eligible) {
        continue;
      }
      let secret: string | undefined;
      if (decryptedById.has(record.id)) {
        secret = decryptedById.get(record.id);
      } else {
        secret = await this.options.secretStore.getSecret(apiKeySecretName(record.id));
        decryptedById.set(record.id, secret);
      }
      if (secret) {
        resolved[provider.id] = secret;
      }
    }
    return resolved;
  }

  /**
   * Which providers have a stored legacy key. Snapshots are read often, so the key
   * map is decrypted at most once per process; every write goes through
   * `setCodexModelProviderApiKey`, which keeps the ids current.
   */
  private codexModelProviderKeyIds?: Set<string>;

  private async readCodexModelProviderKeyIds(): Promise<Set<string>> {
    if (this.codexModelProviderKeyIds) return this.codexModelProviderKeyIds;
    if (!await this.options.secretStore.hasSecret("codexModelProviderKeys").catch(() => false)) {
      return new Set();
    }
    await this.readLegacyCodexModelProviderKeys();
    return this.codexModelProviderKeyIds ?? new Set();
  }

  /**
   * Spawn environment entries that hand each configured provider's key to the
   * Codex App Server. Only the App Server gets these, never helper commands.
   */
  async resolveCodexModelProviderEnv(): Promise<Record<string, string>> {
    const keys = await this.resolveCodexModelProviderKeys();
    const providers = filterProvidersForHarness(this.resolveCodexModelProviders(), "codex");
    const env: Record<string, string> = Object.fromEntries(providers.flatMap((provider) =>
      keys[provider.id] ? [[codexModelProviderApiKeyEnv(provider.id), keys[provider.id]]] : []));
    // Gateway header values ride the same private channel as keys: the App
    // Server's environment, named by `env_http_headers`.
    const secrets = new Map<string, string | undefined>();
    for (const provider of providers) {
      if (provider.managedByGateway) continue;
      for (const [index, name] of codexProviderHeaderEnvNames(provider.id, provider.headers ?? [])) {
        const header = provider.headers![index];
        const value = codexProviderHeaderEnvValue(
          header,
          await this.readGatewayHeaderSecret(provider, header, secrets),
        );
        if (value) env[name] = value;
      }
    }
    return env;
  }

  /**
   * The headers and query parameters PwrAgent's own requests to a provider
   * send (model discovery, Test connection), with each header value
   * resolved. Main process only. An `env` header reads the same login-shell
   * environment Codex gets; a header with no value is left out.
   */
  async resolveCodexProviderGateway(
    provider: CodexModelProviderSettings,
    shared: GatewayResolution = { secrets: new Map() },
  ): Promise<CodexProviderGatewayRequest> {
    const headers: Record<string, string> = {};
    for (const header of provider.headers ?? []) {
      let value: string | undefined;
      if (header.source === "env") {
        shared.spawnEnv ??= await this.resolveHostSpawnEnvAsync();
        value = shared.spawnEnv[header.env] || undefined;
      } else {
        value = codexProviderHeaderEnvValue(
          header,
          await this.readGatewayHeaderSecret(provider, header, shared.secrets),
        );
      }
      if (value) headers[header.name] = value;
    }
    return {
      headers,
      query: (provider.queryParams ?? []).map(({ name, value }) => [name, value]),
    };
  }

  /**
   * Gateway settings for every provider that has any, by provider id, for
   * OpenCode's config. Each vault key and the login-shell environment are
   * read once for the whole set. Gateway-managed providers are left out, as
   * for Codex.
   */
  async resolveCodexProviderGateways(
    providers: readonly CodexModelProviderSettings[],
  ): Promise<Record<string, CodexProviderGatewayRequest>> {
    const gateways: Record<string, CodexProviderGatewayRequest> = {};
    const shared: GatewayResolution = { secrets: new Map() };
    for (const provider of providers) {
      if (provider.managedByGateway) continue;
      if (!provider.headers?.length && !provider.queryParams?.length) continue;
      Object.defineProperty(gateways, provider.id, {
        value: await this.resolveCodexProviderGateway(provider, shared),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return gateways;
  }

  /**
   * Environment entries one provider's gateway headers need in a Codex
   * process of its own, such as the portable discovery probe, whose
   * environment holds nothing else from the operator's.
   */
  async resolveCodexProviderHeaderEnv(
    provider: CodexModelProviderSettings,
  ): Promise<Record<string, string>> {
    const env: Record<string, string> = {};
    const secrets = new Map<string, string | undefined>();
    let spawnEnv: NodeJS.ProcessEnv | undefined;
    for (const [index, header] of (provider.headers ?? []).entries()) {
      if (header.source === "env") {
        spawnEnv ??= await this.resolveHostSpawnEnvAsync();
        const value = spawnEnv[header.env];
        if (value) env[header.env] = value;
        continue;
      }
      const value = codexProviderHeaderEnvValue(header, await this.readGatewayHeaderSecret(provider, header, secrets));
      if (value) env[codexProviderHeaderEnv(provider.id, index)] = value;
    }
    return env;
  }

  /** The vault key an `apiKey` header names, when it may be used for this provider. */
  private async readGatewayHeaderSecret(
    provider: CodexModelProviderSettings,
    header: CodexProviderHeader,
    cache: Map<string, string | undefined>,
  ): Promise<string | undefined> {
    if (header.source !== "apiKey" || !header.apiKeyId) return undefined;
    // Eligibility depends on the provider's endpoint, so it is checked for
    // each provider; only the vault read is shared, once per key.
    const record = this.readApiKeyRecords().find((candidate) => candidate.id === header.apiKeyId);
    if (!record || !evaluateApiKeyEligibility(record, "codex_model_provider", provider.baseUrl).eligible) {
      return undefined;
    }
    if (cache.has(record.id)) return cache.get(record.id);
    const secret = await this.options.secretStore.getSecret(apiKeySecretName(record.id)).catch(() => undefined);
    cache.set(record.id, secret);
    return secret;
  }

  /**
   * Standalone API key vault entries eligible for third-party OpenAI-compatible
   * OpenCode providers (e.g. MathOS, OpenRouter, custom endpoints).
   */
  async resolveEligibleOpenCodeVaultEntries(
    coveredBaseUrls?: readonly string[],
    options?: { onlyProviderIds?: readonly string[] },
  ): Promise<OpenCodeVaultProviderInput[]> {
    // The same configured providers the Settings summary classifies against
    // (`buildOpenCodeCatalogSummary`), so a key bound to a provider is never
    // also launched as a standalone entry, and both sides agree on each id.
    return await readEligibleOpenCodeVaultEntries({
      records: this.readApiKeyRecords(),
      getSecret: (secretName) => this.options.secretStore.getSecret(secretName),
      coveredProviders: this.resolveCodexModelProviders(),
      coveredBaseUrls,
      ...(options?.onlyProviderIds ? { onlyProviderIds: options.onlyProviderIds } : {}),
    });
  }

  /**
   * Build the secret-free OpenCode provider config + companion env map from
   * PwrAgent's configured third-party providers and eligible vault entries.
   * A local provider without a configured window is sized from its server.
   */
  async resolveOpenCodeRuntimeConfig(): Promise<OpenCodeRuntimeConfig | undefined> {
    return await resolveOpenCodeRuntimeConfigFromSettings(this, {
      probeLocalContextWindow: (baseUrl) => probeLocalModelContextWindow(baseUrl),
    });
  }

  /** Save or, with no key, clear one provider's API key. */
  async setCodexModelProviderApiKey(providerId: string, apiKey: string | undefined): Promise<void> {
    if (!isValidCodexModelProviderId(providerId)) {
      throw new Error("Unknown model provider id.");
    }
    const key = apiKey?.trim();
    if (key && (key.length > 4096 || /[\0\r\n]/.test(key))) {
      throw new Error("The API key must be one line.");
    }
    // Every provider's key lives in one secret, so writes take turns: two
    // overlapping read-modify-writes would each drop the other's change.
    const write = this.codexModelProviderKeyWrites
      .catch(() => undefined)
      .then(() => this.writeCodexModelProviderApiKey(providerId, key));
    this.codexModelProviderKeyWrites = write;
    await write;
  }

  private codexModelProviderKeyWrites: Promise<void> = Promise.resolve();

  private async writeCodexModelProviderApiKey(providerId: string, key: string | undefined): Promise<void> {
    const keys = await this.readLegacyCodexModelProviderKeys();
    if (key) {
      keys[providerId] = key;
    } else {
      delete keys[providerId];
    }
    if (Object.keys(keys).length) {
      await this.options.secretStore.setSecret("codexModelProviderKeys", JSON.stringify(keys));
    } else {
      await this.options.secretStore.deleteSecret("codexModelProviderKeys");
    }
    this.codexModelProviderKeyIds = new Set(Object.keys(keys));
    this.emitCodexModelProviderKeysChanged();
  }

  private readonly codexModelProviderKeyListeners = new Set<() => void>();

  /** Keys reach Codex through its environment, so a change needs a reconnect. */
  onCodexModelProviderKeysChanged(listener: () => void): () => void {
    this.codexModelProviderKeyListeners.add(listener);
    return () => this.codexModelProviderKeyListeners.delete(listener);
  }

  private readonly openCodeVaultConfigListeners = new Set<() => void>();

  /** Standalone OpenAI-compatible vault key changes invalidate OpenCode only. */
  onOpenCodeVaultConfigChanged(listener: () => void): () => void {
    this.openCodeVaultConfigListeners.add(listener);
    return () => this.openCodeVaultConfigListeners.delete(listener);
  }

  private emitOpenCodeVaultConfigChanged(): void {
    for (const listener of this.openCodeVaultConfigListeners) {
      try {
        listener();
      } catch {
        // A listener failure must not undo a saved key.
      }
    }
  }

  private emitCodexModelProviderKeysChanged(): void {
    if (this.resolveOutpostModelProxies().some((proxy) => proxy.codexProviderId)) {
      this.emitOutpostModelProxySecretsChanged();
    }
    for (const listener of this.codexModelProviderKeyListeners) {
      try {
        listener();
      } catch {
        // A listener failure must not undo a saved key.
      }
    }
  }

  async syncOutpostProviders(gateway: string, declarations: unknown): Promise<"synced" | { conflicts: string[] }> {
    this.configStore.reloadFromDisk("watch");
    if (this.configStore.fileStatus().kind === "invalid") throw new Error("Invalid Outpost config.");
    const current = this.resolveCodexModelProviders();
    const { providers, result } = mergeOutpostProviders(gateway, declarations, current);
    if (providers !== current) {
      await this.writeConfigPatchTargeted({ models: { codex: { providers } } });
    }
    return result;
  }

  resolveOutpostModelProxies(): OutpostModelProxyConfig[] {
    return [...(this.readFederationConfig().outpostModelProxies ?? [])];
  }

  // A single serialized map update covers every grant, including upgrades from
  // the old proxy-only slot. Never regenerate a token on a storage read error.
  async prepareOutpostModelProxyPlaceholders(generate = true, enrolled?: readonly string[]): Promise<{
    placeholders: Record<string, string>; error?: string;
  }> {
    const task = this.outpostModelProxyPlaceholderWrites.catch(() => undefined).then(async () => {
      const { placeholders, error } = await this.readOutpostModelProxyPlaceholderMap();
      if (error) return { placeholders: {}, error };
      let changed = false;
      const proxies = this.resolveOutpostModelProxies();
      // Only an authoritative enrollment snapshot can retire dynamic grants.
      // Offline peers remain enrolled. A future enrollment needs a fresh token.
      if (enrolled) {
        const roster = new Set(enrolled);
        const dynamic = new Set(proxies.filter((proxy) => proxy.allOutposts).map((proxy) => proxy.id));
        for (const slot of Object.keys(placeholders)) {
          const [id, peer] = slot.replace(/^cleared:/u, "").split(":");
          if (id && peer && dynamic.has(id) && !roster.has(peer)) {
            delete placeholders[slot];
            changed = true;
          }
        }
      }
      for (const proxy of proxies) {
        if (!proxy.allOutposts && Object.hasOwn(placeholders, proxy.id)) {
          placeholders[outpostProxyGrantId(proxy.id, proxy.authorizedPeerId)] ??= placeholders[proxy.id]!;
          delete placeholders[proxy.id];
          changed = true;
        }
        if (!generate || proxy.enabled === false) continue;
        for (const peer of outpostProxyPeers(proxy, enrolled)) {
          const id = outpostProxyGrantId(proxy.id, peer);
          if (placeholders[id] || placeholders[`cleared:${id}`]) continue;
          placeholders[id] = `ph_${randomBytes(16).toString("hex")}`;
          changed = true;
        }
      }
      if (changed) {
        await this.options.secretStore.setSecret("outpostModelProxyPlaceholders", JSON.stringify(placeholders));
        this.outpostModelProxyPlaceholderIds = new Set(Object.keys(placeholders));
      }
      return { placeholders };
    });
    this.outpostModelProxyPlaceholderWrites = task.then(() => undefined, () => undefined);
    return await task;
  }

  private outpostModelProxyPlaceholderIds?: Set<string>;
  private outpostModelProxyPlaceholderWrites: Promise<void> = Promise.resolve();
  private readonly outpostModelProxySecretListeners = new Set<() => void>();

  onOutpostModelProxySecretsChanged(listener: () => void): () => void {
    this.outpostModelProxySecretListeners.add(listener);
    return () => this.outpostModelProxySecretListeners.delete(listener);
  }

  private emitOutpostModelProxySecretsChanged(): void {
    for (const listener of this.outpostModelProxySecretListeners) {
      try {
        listener();
      } catch {
        // A listener failure must not undo a saved secret.
      }
    }
  }

  private async readOutpostModelProxyPlaceholderMap(): Promise<{
    placeholders: Record<string, string>;
    error?: string;
    errorKind?: "storage_unavailable" | "access_error" | "malformed";
  }> {
    const storageState = this.options.secretStore.describe();
    if (!storageState.available) {
      return {
        placeholders: {},
        error: storageState.unavailableReason ?? "Host Secure Storage is unavailable.",
        errorKind: "storage_unavailable",
      };
    }
    const raw = await this.options.secretStore.getSecret("outpostModelProxyPlaceholders");
    const accessError = this.options.secretStore.getSecretAccessError?.("outpostModelProxyPlaceholders");
    if (accessError) {
      return { placeholders: {}, error: accessError, errorKind: "access_error" };
    }
    try {
      const parsed = parseStringSecretMap(raw);
      this.outpostModelProxyPlaceholderIds = new Set(Object.keys(parsed));
      return { placeholders: parsed };
    } catch {
      return {
        placeholders: {},
        error: "Stored Outpost model proxy placeholders are malformed; re-save or rotate the placeholder.",
        errorKind: "malformed",
      };
    }
  }

  private async readOutpostModelProxyPlaceholderIds(): Promise<Set<string>> {
    if (this.outpostModelProxyPlaceholderIds) return this.outpostModelProxyPlaceholderIds;
    if (!await this.options.secretStore.hasSecret("outpostModelProxyPlaceholders").catch(() => false)) {
      return new Set();
    }
    await this.readOutpostModelProxyPlaceholderMap();
    return this.outpostModelProxyPlaceholderIds ?? new Set();
  }

  async readOutpostModelProxyPlaceholder(
    proxyId: string,
  ): Promise<{ value?: string; error?: string }> {
    if (!isValidOutpostModelProxyId(proxyId)) return {};
    const { placeholders, error } = await this.readOutpostModelProxyPlaceholderMap();
    if (error) return { error };
    const proxy = this.resolveOutpostModelProxies().find((entry) => entry.id === proxyId);
    return { value: (proxy && placeholders[outpostProxyGrantId(proxyId, proxy.authorizedPeerId)]) ?? placeholders[proxyId] };
  }

  async setOutpostModelProxyPlaceholder(
    proxyId: string,
    placeholder: string | undefined,
    peerId?: string,
  ): Promise<{ fingerprint?: string }> {
    if (!isValidOutpostModelProxyId(proxyId)) {
      throw new Error("Unknown Outpost model proxy id.");
    }
    const proxy = this.resolveOutpostModelProxies().find((entry) => entry.id === proxyId);
    if (peerId !== undefined && (!proxy || (!proxy.allOutposts && !outpostProxyPeers(proxy).includes(peerId)))) {
      throw new Error("Unknown Outpost grant.");
    }
    const primary = !peerId || peerId === proxy?.authorizedPeerId;
    const slot = proxy ? outpostProxyGrantId(proxyId, peerId ?? proxy.authorizedPeerId) : proxyId;
    const validated = placeholder === undefined || placeholder.trim() === ""
      ? undefined
      : validateOutpostModelProxyPlaceholder(placeholder);
    let fingerprint: string | undefined;
    const write = this.outpostModelProxyPlaceholderWrites
      .catch(() => undefined)
      .then(async () => {
        const { placeholders, error, errorKind } = await this.readOutpostModelProxyPlaceholderMap();
        if (error) {
          // Never wipe existing secrets on Secure Storage unavailability or
          // transient decryption/Keychain access errors (for either set or clear).
          // Allow replacing malformed JSON when setting/rotating a new placeholder.
          if (errorKind !== "malformed" || validated === undefined) {
            throw new Error(error);
          }
        }
        if (primary) delete placeholders[proxyId];
        if (validated) {
          delete placeholders[`cleared:${slot}`];
          placeholders[slot] = validated;
          fingerprint = deriveApiKeyFingerprint(validated);
        } else {
          delete placeholders[slot];
          // An explicit clear must remain disabled through reconnects.
          if (proxy) placeholders[`cleared:${slot}`] = "true";
        }
        if (Object.keys(placeholders).length > 0) {
          await this.options.secretStore.setSecret(
            "outpostModelProxyPlaceholders",
            JSON.stringify(placeholders),
          );
        } else {
          await this.options.secretStore.deleteSecret("outpostModelProxyPlaceholders");
        }
        this.outpostModelProxyPlaceholderIds = new Set(Object.keys(placeholders));
      });
    this.outpostModelProxyPlaceholderWrites = write;
    await write;
    const configured = this.resolveOutpostModelProxies();
    if (primary && configured.some((entry) => entry.id === proxyId && entry.authorizedPeerId === proxy?.authorizedPeerId)) {
      const nextProxies = configured.map((entry) => {
        if (entry.id !== proxyId) return entry;
        const { placeholderFingerprint: _old, ...rest } = entry;
        return fingerprint ? { ...rest, placeholderFingerprint: fingerprint } : rest;
      });
      await this.writeConfigPatchTargeted({
        federation: { outpostModelProxies: nextProxies },
      });
    }
    this.emitOutpostModelProxySecretsChanged();
    return { fingerprint };
  }

  async generateOutpostModelProxyPlaceholder(
    proxyId: string,
    peerId?: string,
  ): Promise<{ placeholder: string; fingerprint: string }> {
    const placeholder = `ph_${randomBytes(16).toString("hex")}`;
    const { fingerprint } = await this.setOutpostModelProxyPlaceholder(proxyId, placeholder, peerId);
    return {
      placeholder,
      fingerprint: fingerprint ?? deriveApiKeyFingerprint(placeholder),
    };
  }

  async pruneOutpostModelProxyPlaceholders(validProxyIds: ReadonlySet<string>): Promise<void> {
    const write = this.outpostModelProxyPlaceholderWrites
      .catch(() => undefined)
      .then(async () => {
        if (!await this.options.secretStore.hasSecret("outpostModelProxyPlaceholders").catch(() => false)) {
          this.outpostModelProxyPlaceholderIds = new Set();
          return;
        }
        const { placeholders, error } = await this.readOutpostModelProxyPlaceholderMap();
        if (error) return;
        let changed = false;
        const all = new Set(this.resolveOutpostModelProxies().filter((proxy) => proxy.allOutposts).map((proxy) => proxy.id));
        for (const id of Object.keys(placeholders)) {
          const grant = id.replace(/^cleared:/u, "");
          if (!validProxyIds.has(grant) && !all.has(grant.split(":")[0]!)) {
            delete placeholders[id];
            changed = true;
          }
        }
        if (!changed) return;
        if (Object.keys(placeholders).length > 0) {
          await this.options.secretStore.setSecret(
            "outpostModelProxyPlaceholders",
            JSON.stringify(placeholders),
          );
        } else {
          await this.options.secretStore.deleteSecret("outpostModelProxyPlaceholders");
        }
        this.outpostModelProxyPlaceholderIds = new Set(Object.keys(placeholders));
        this.emitOutpostModelProxySecretsChanged();
      });
    this.outpostModelProxyPlaceholderWrites = write;
    await write;
  }

  async resolveOutpostModelProxyApiKey(
    proxy: OutpostModelProxyConfig,
  ): Promise<
    | { status: "ok"; value: string; keyId: string }
    | { status: "missing" | "unreadable" | "ineligible"; reason: string }
  > {
    if (proxy.codexProviderId) {
      const provider = this.resolveCodexModelProviders().find((entry) => entry.id === proxy.codexProviderId);
      if (!provider || provider.baseUrl !== proxy.upstreamUrl || provider.managedByGateway) {
        return { status: "missing", reason: "Select an available host Codex provider." };
      }
      if (!provider.apiKeyId) {
        const keys = await this.readLegacyCodexModelProviderKeys();
        const key = Object.hasOwn(keys, provider.id) ? keys[provider.id]?.trim() : undefined;
        return key ? { status: "ok", value: key, keyId: provider.id }
          : { status: "missing", reason: "Store an API key for this provider in AI Providers → Codex." };
      }
      proxy = { ...proxy, apiKeyId: provider.apiKeyId };
    }
    if (!proxy.apiKeyId) {
      return {
        status: "missing",
        reason: "No API key is bound in Secure Storage. Select or add a key in Settings → Federation.",
      };
    }
    const storageState = this.options.secretStore.describe();
    if (!storageState.available) {
      return {
        status: "unreadable",
        reason: storageState.unavailableReason ?? "Host Secure Storage is unavailable.",
      };
    }
    const record = this.readApiKeyRecords().find((entry) => entry.id === proxy.apiKeyId);
    if (!record) {
      return {
        status: "missing",
        reason: "The bound API key no longer exists. Select or add a replacement key in Settings → Federation.",
      };
    }
    if (proxy.codexProviderId && !evaluateApiKeyEligibility(record, "codex_model_provider", proxy.upstreamUrl).eligible) {
      return { status: "ineligible", reason: "The key is no longer eligible for this Codex provider." };
    }
    const eligibility = evaluateApiKeyEligibility(record, "outpost_model_proxy", proxy.upstreamUrl);
    if (!eligibility.eligible) {
      const detail = eligibility.originMismatch
        ? "does not match the proxy's upstream origin"
        : !eligibility.enabled
          ? "is not enabled for Outpost model proxies"
          : "is not compatible with Outpost model proxies";
      return {
        status: "ineligible",
        reason: `Bound API key "${record.name}" ${detail}. Update the key or select another in Settings → Federation.`,
      };
    }
    const slot = apiKeySecretName(record.id);
    const value = await this.options.secretStore.getSecret(slot);
    const accessError = this.options.secretStore.getSecretAccessError?.(slot);
    if (accessError) {
      return {
        status: "unreadable",
        reason: `Could not read API key "${record.name}" from Secure Storage: ${accessError}`,
      };
    }
    if (!value?.trim()) {
      return {
        status: "missing",
        reason: `API key "${record.name}" has no secret stored in Secure Storage. Rotate or re-enter it in Settings → API Keys.`,
      };
    }
    return { status: "ok", value: value.trim(), keyId: record.id };
  }

  private readonly codexModelProviderCatalogRefreshers = new Set<(providerIds?: readonly string[]) => Promise<void>>();

  /**
   * The owner reads provider catalogs, so it registers how to read them
   * again; Settings' Refresh waits for that read.
   */
  onCodexModelProviderCatalogRefresh(refresh: (providerIds?: readonly string[]) => Promise<void>): () => void {
    this.codexModelProviderCatalogRefreshers.add(refresh);
    return () => this.codexModelProviderCatalogRefreshers.delete(refresh);
  }

  /** Read the named providers' model lists again, or every provider's. */
  async refreshCodexModelProviderCatalogs(providerIds?: readonly string[]): Promise<void> {
    if (this.codexModelProviderCatalogRefreshers.size === 0) {
      throw new Error("Codex is not running, so there is no model list to refresh.");
    }
    await Promise.all([...this.codexModelProviderCatalogRefreshers].map((refresh) => refresh(providerIds)));
  }

  resolveCodexLocalModelIds(): string[] {
    return [...(this.readModelsConfig().codex?.localModelIds ?? [])];
  }

  resolveCodexFastAllowed(): boolean {
    return this.resolveConfigBoolean(
      this.readModelsConfig().codex?.allowFast,
      true,
    ).value;
  }

  /** Registry construction needs the cached env, not an interactive shell.
   * Actual provider, ACP, terminal, and setup-script launches await
   * resolveHostSpawnEnvAsync before spawning. */
  readHostSpawnEnvSnapshot(): NodeJS.ProcessEnv {
    return this.options.resolveCodexShellEnv
      ? this.resolveCodexSpawnEnv()
      : this.ensureBaseHostSpawnEnv();
  }

  readCodexSpawnEnvSnapshot(): NodeJS.ProcessEnv {
    return this.readHostSpawnEnvSnapshot();
  }

  resolveCodexSpawnEnv(): NodeJS.ProcessEnv {
    if (this.options.resolveCodexShellEnv) {
      return this.withStartupCodexHome(
        buildPwrAgentChildProcessEnv(
          mergeLoginShellEnvIntoEnv(buildPwrAgentChildProcessEnv(this.env), {
            resolveShellEnv: this.options.resolveCodexShellEnv,
            // Preserve the in-tree copy's diagnostic logging (the kit defaults to
            // no-op when no logger is injected).
            logger: getMainLogger("pwragent:shell-environment"),
          }),
        ),
      );
    }

    const targetEnv = this.ensureBaseHostSpawnEnv();
    void this.resolveHostSpawnEnvAsync();
    return targetEnv;
  }

  /**
   * Single hydrated interactive login-shell environment shared by every
   * provider (Codex, Claude, ACP), integrated terminals, and workspace setup
   * commands so no runtime can drift or miss the user's shell PATH.
   */
  async resolveHostSpawnEnvAsync(): Promise<NodeJS.ProcessEnv> {
    if (this.options.resolveCodexShellEnv) {
      return this.resolveCodexSpawnEnv();
    }

    const canServeStale =
      this.hasHydratedHostSpawnEnv && this.hostSpawnEnvHydratedAt !== undefined;
    if (this.hostSpawnEnvHydrationPromise) {
      if (canServeStale) {
        return this.syncHostSpawnEnvGitRuntime();
      }
      await this.hostSpawnEnvHydrationPromise;
      return this.syncHostSpawnEnvGitRuntime();
    }

    const targetEnv = this.ensureBaseHostSpawnEnv();
    const hydrationTtlMs = this.hostSpawnEnvHydrationSucceeded
      ? CODEX_DISCOVERY_SUCCESS_TTL_MS
      : CODEX_DISCOVERY_NOT_INSTALLED_TTL_MS;
    if (
      this.hostSpawnEnvHydratedAt !== undefined
      && this.now() - this.hostSpawnEnvHydratedAt < hydrationTtlMs
    ) {
      return targetEnv;
    }

    const hydrationPromise = this.commandDiscoveryLifetime.run(
      () => resolveInteractiveLoginShellEnvAsync(this.env, this.commandDiscoveryLifetime.signal)
        .then((shellEnv) => {
          const logger = getMainLogger("pwragent:shell-environment");
          if (!shellEnv || Object.keys(shellEnv).length === 0) {
            this.hostSpawnEnvHydratedAt = this.now();
            this.hostSpawnEnvHydrationSucceeded = false;
            logger.warn("login-shell-env-merge-empty", {
              parentPathLength: this.env.PATH?.length ?? 0,
              parentShell: this.env.SHELL,
              shellCandidates: defaultLoginShellCandidates(this.env),
            });
            return this.syncHostSpawnEnvGitRuntime();
          }

          logger.info("login-shell-env-merged", {
            keys: Object.keys(shellEnv).length,
            parentPathLength: this.env.PATH?.length ?? 0,
            hydratedPathLength: shellEnv.PATH?.length ?? 0,
            hadNvmDir: Boolean(shellEnv.NVM_DIR),
            hadHomebrewPrefix: Boolean(shellEnv.HOMEBREW_PREFIX),
          });
          const rebuiltRaw = buildPwrAgentChildProcessEnv(this.env, shellEnv);
          if (this.startupCodexHome) {
            rebuiltRaw.CODEX_HOME = this.startupCodexHome;
          }
          this.rawHostSpawnEnv = rebuiltRaw;
          this.rawHostSpawnEnvRevision += 1;
          this.hostSpawnEnvHydratedAt = this.now();
          this.hostSpawnEnvHydrationSucceeded = true;
          this.hasHydratedHostSpawnEnv = true;
          return this.syncHostSpawnEnvGitRuntime();
        }),
      targetEnv,
    );
    const trackedHydration = hydrationPromise.finally(() => {
      if (this.hostSpawnEnvHydrationPromise === trackedHydration) {
        this.hostSpawnEnvHydrationPromise = undefined;
      }
    });
    this.hostSpawnEnvHydrationPromise = trackedHydration;
    if (canServeStale) {
      void trackedHydration.catch(() => undefined);
      return targetEnv;
    }
    return await trackedHydration;
  }

  async resolveCodexSpawnEnvAsync(): Promise<NodeJS.ProcessEnv> {
    return await this.resolveHostSpawnEnvAsync();
  }

  async resolveTerminalSpawnEnvAsync(): Promise<NodeJS.ProcessEnv> {
    return await this.resolveHostSpawnEnvAsync();
  }

  private ensureBaseHostSpawnEnv(): NodeJS.ProcessEnv {
    if (!this.rawHostSpawnEnv) {
      const baseRaw = buildPwrAgentChildProcessEnv(this.env);
      if (this.startupCodexHome) {
        baseRaw.CODEX_HOME = this.startupCodexHome;
      }
      this.rawHostSpawnEnv = baseRaw;
      this.rawHostSpawnEnvRevision += 1;
    }
    this.hostSpawnEnv ??= {};
    return this.syncHostSpawnEnvGitRuntime();
  }

  /**
   * The Codex command PwrAgent launches right now. Gating this on
   * `experimental.tokenMiserEnabled` instead would answer `undefined` while
   * the managed runtime is still installing or after it failed, even though a
   * thread started at that moment falls back to the configured command.
   */
  private resolveActiveCodexCommand(
    config: Pick<DesktopSettingsConfig, "models">,
  ): string | undefined {
    return this.managedCodexRuntime?.command
      ?? this.resolveCodexCommandPreferenceFromConfig(config);
  }

  private resolveCodexCommandPreferenceFromConfig(
    config: Pick<DesktopSettingsConfig, "models">,
  ): string | undefined {
    return (
      readEnvString(this.env, CODEX_COMMAND_ENV)
      || config.models?.codex?.path
      || undefined
    );
  }

  private async resolveManagedCodexRuntime(
    config: DesktopSettingsConfig,
    checkMode: ManagedCodexCheckMode,
    onBackgroundUpdate?: (runtime: ManagedCodexRuntime) => Promise<void>,
  ): Promise<ManagedCodexRuntime | undefined> {
    if (
      !this.options.ensureManagedCodexRuntime
      || !isManagedCodexWanted(
        this.resolveConfigBoolean(
          config.experimental?.tokenMiserEnabled,
          false,
        ).value,
        this.resolveConfigBoolean(
          config.models?.codex?.managedBuilds,
          false,
        ).value,
      )
    ) {
      return undefined;
    }
    return await this.options.ensureManagedCodexRuntime({
      checkMode,
      channel: config.models?.codex?.managedBuildChannel
        ?? MANAGED_CODEX_BUILD_CHANNEL_DEFAULT,
      signal: this.resolveManagedCodexUpdateSignal(),
      ...(onBackgroundUpdate ? { onBackgroundUpdate } : {}),
    });
  }

  private resolveManagedCodexUpdateSignal(): AbortSignal {
    if (
      !this.managedCodexUpdateAbortController
      || this.managedCodexUpdateAbortController.signal.aborted
    ) {
      this.managedCodexUpdateAbortController = new AbortController();
    }
    return this.managedCodexUpdateAbortController.signal;
  }

  private abortManagedCodexUpdate(): void {
    this.managedCodexUpdateAbortController?.abort();
    this.managedCodexUpdateAbortController = undefined;
  }

  private syncHostSpawnEnvGitRuntime(): NodeJS.ProcessEnv {
    const gitPreference = this.resolveGitCommandPreference();
    const proxy = this.resolveNetworkProxyEnvInputs();
    const envKey = [
      this.rawHostSpawnEnvRevision,
      gitPreference ?? "",
      getSelectedManagedGit() ?? "",
      bundledGitDirectory(),
      resolvePwragentRoot(),
      networkProxyCacheKey(proxy.settings, proxy.passwords),
    ].join("\0");
    if (this.hostSpawnEnvKey === envKey) {
      return this.hostSpawnEnv!;
    }
    const next = gitRuntimeEnvironment(this.rawHostSpawnEnv!, gitPreference);
    if (this.startupCodexHome) {
      next.CODEX_HOME = this.startupCodexHome;
    }
    applyNetworkProxyEnvironment(next, proxy.settings, {
      passwords: proxy.passwords,
      platform: process.platform,
    });
    const target = this.hostSpawnEnv!;
    for (const key of Object.keys(target)) delete target[key];
    Object.assign(target, next);
    this.hostSpawnEnvKey = envKey;
    return target;
  }

  private withStartupCodexHome(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    env = gitRuntimeEnvironment(env, this.resolveGitCommandPreference());
    const proxy = this.resolveNetworkProxyEnvInputs();
    applyNetworkProxyEnvironment(env, proxy.settings, {
      passwords: proxy.passwords,
      platform: process.platform,
    });
    if (!this.startupCodexHome) return env;
    return {
      ...env,
      CODEX_HOME: this.startupCodexHome,
    };
  }

  private async readNetworkSettingsSnapshot(
    config: DesktopSettingsConfig,
    storageAvailable: boolean,
  ): Promise<DesktopNetworkSettingsSnapshot> {
    const proxy = config.network?.proxy;
    const value = <T,>(saved: T | undefined, fallback: T): DesktopSettingsValue<T> =>
      saved !== undefined ? { value: saved, source: "config" } : { value: fallback, source: "default" };
    // A password typed into config.toml by hand still reaches the launcher,
    // but never the renderer: show the URL without it.
    const url = (saved: string | undefined, kind: NetworkProxyKind): string | undefined => {
      if (saved === undefined) return undefined;
      const result = validateProxyUrl(saved, kind);
      return result.ok && !result.empty ? result.url : redactUrlCredentials(saved);
    };
    const passwordStates = await Promise.all(NETWORK_PROXY_KINDS.map(async (spec) => [
      spec.kind,
      await this.readSecretState(NETWORK_PROXY_PASSWORD_SECRETS[spec.kind], undefined, storageAvailable),
    ] as const));
    return {
      proxy: {
        mode: value(proxy?.mode, DEFAULT_NETWORK_PROXY_MODE),
        httpProxy: value(url(proxy?.httpProxy, "http"), ""),
        httpsProxy: value(url(proxy?.httpsProxy, "https"), ""),
        allProxy: value(url(proxy?.allProxy, "all"), ""),
        noProxy: value(proxy?.noProxy, []),
        passwords: Object.fromEntries(passwordStates) as DesktopNetworkSettingsSnapshot["proxy"]["passwords"],
        passwordInConfig: Object.fromEntries(NETWORK_PROXY_KINDS.map((spec) => {
          const saved = networkProxyUrlFor(resolveNetworkProxySettings(proxy), spec.kind);
          const result = saved ? validateProxyUrl(saved, spec.kind) : undefined;
          return [spec.kind, Boolean(result?.ok && !result.empty && result.password !== undefined)];
        })),
        // What System mode passes on: the login-shell env before PwrAgent's
        // proxy settings apply, never with credentials.
        inherited: describeProxyEnvironment(this.rawHostSpawnEnv ?? this.env),
      },
    };
  }

  /**
   * `[network.proxy]` and the passwords its URLs need. Passwords are read only
   * for a manual URL that names a user, and only to build a child env.
   */
  private resolveNetworkProxyEnvInputs(): {
    settings: NetworkProxySettings;
    passwords: NetworkProxyPasswords;
  } {
    const settings = resolveNetworkProxySettings(this.configStore.read("network").proxy);
    const passwords: NetworkProxyPasswords = {};
    if (settings.mode === "manual") {
      for (const spec of NETWORK_PROXY_KINDS) {
        if (!networkProxyUrlFor(settings, spec.kind)?.includes("@")) continue;
        const password = this.options.secretStore.getSecretSync?.(NETWORK_PROXY_PASSWORD_SECRETS[spec.kind]);
        if (password) passwords[spec.kind] = password;
      }
    }
    return { settings, passwords };
  }

  resolveGhCommandPreference(): string | undefined {
    const configured = this.configStore.read("applications").gh?.path;
    return (
      readEnvString(this.env, GH_COMMAND_ENV)
      || configured
      || undefined
    );
  }

  /**
   * Whether PwrAgent may read this forge at all.
   *
   * Reads the resolved snapshot value rather than raw config so the
   * derived "on when the CLI is installed" default and any env override
   * apply here exactly as they do in Settings — the pane and the fetcher
   * must never disagree about whether a forge is live.
   */
  isForgeEnabled(provider: ForgeKind): boolean {
    // Sync on purpose: the PR fetcher calls this per lookup, long after
    // startup discovery has settled, so the memoized result is available.
    return this.resolveForgeEnabled(
      provider,
      ({
        github: this.ghDiscoveryCache?.result,
        gitlab: this.glabDiscoveryCache?.result,
      } satisfies Record<ForgeKind, unknown>)[provider],
    ).value;
  }

  /**
   * The one derivation both the Settings snapshot and `isForgeEnabled`
   * read, so the pane and the PR fetcher cannot disagree about whether a
   * forge is live. Takes the discovery snapshot rather than reading it, so
   * the caller decides how settled that evidence is: the projection awaits
   * the in-flight probe first, the fetcher gate reads the memoized result.
   */
  private resolveForgeEnabled(
    provider: ForgeKind,
    discovery: { candidates: Array<{ executable: boolean }> } | undefined,
  ): DesktopSettingsValue<boolean> {
    const applications = this.configStore.read("applications");
    return this.resolveBoolean(
      applications[FORGE_PRODUCTS[provider].cli]?.enabled,
      forgeCliPresent(discovery),
      ({ github: GH_ENABLED_ENV, gitlab: GLAB_ENABLED_ENV } satisfies Record<ForgeKind, string>)[provider],
    );
  }

  resolveGlabCommandPreference(): string | undefined {
    const configured = this.configStore.read("applications").glab?.path;
    return (
      readEnvString(this.env, GLAB_COMMAND_ENV)
      || configured
      || undefined
    );
  }

  resolveGlabHostPreference(): string | undefined {
    const configured = this.configStore.read("applications").glab?.host;
    return (
      readEnvString(this.env, GLAB_HOST_ENV)
      || configured?.trim()
      || undefined
    );
  }

  resolveForgeHostSelection(provider: ForgeKind): {
    mode: "all" | "selected";
    allowedHosts: string[];
  } {
    const applications = this.configStore.read("applications");
    const entry = applications[FORGE_PRODUCTS[provider].cli];
    return {
      mode: entry?.hostSelection ?? "all",
      allowedHosts: entry?.allowedHosts ?? [],
    };
  }

  resolveGitCommandPreference(): string | undefined {
    return readEnvString(this.env, GIT_COMMAND_ENV)
      ?? (this.configStore.read("applications").git?.path?.trim() || undefined);
  }

  /**
   * The downloaded PwrDrvr Git release this profile chose with Use. Git
   * resolution consults it only when no explicit command is set.
   */
  resolveManagedGitSelection(): string | undefined {
    if (!managedGitSupported()) return undefined;
    const choice = currentGitRuntimeChoice({
      managed: this.configStore.read("applications").git?.managed,
    });
    return choice.kind === "managed" ? choice.generation : undefined;
  }

  /** git and git-lfs of the bundle or the selected release, for terminals. */
  private resolveRuntimeGitCommands(): string[] {
    const managed = this.resolveManagedGitSelection();
    if (!managed) return [bundledGitExecutable(), bundledGitLfsExecutable()];
    try {
      const { root, executable } = resolveManagedGitRuntime(managed);
      return [executable, path.join(root, "libexec", "git-core", "git-lfs")];
    } catch {
      // A rejected release puts nothing of PwrAgent's on a terminal's PATH.
      return [];
    }
  }

  private async readManagedGitSnapshot(
    git: {
      path?: string;
      managed?: string;
      managedPrevious?: string;
      managedBuildChannel?: DesktopUpdateChannel;
    } | undefined,
  ): Promise<DesktopManagedGitSnapshot> {
    const supported = managedGitSupported();
    const track = git?.managedBuildChannel ?? MANAGED_GIT_BUILD_CHANNEL_DEFAULT;
    if (!supported) return { supported, bundledVersion: BUNDLED_GIT_VERSION, track, tracks: {}, releases: [] };
    const [releases, check] = await Promise.all([
      listManagedGitGenerations().catch(() => []),
      readManagedGitCheck(),
    ]);
    const selected = this.resolveManagedGitSelection();
    const previous = decodeGitRuntimeChoice(git?.managedPrevious);
    const installing = managedGitInstallInProgress();
    const answer = check?.tracks[track];
    const latest = check?.tracks.latest;
    const prerelease = check?.tracks.prerelease;
    return {
      supported,
      bundledVersion: BUNDLED_GIT_VERSION,
      track,
      tracks: {
        ...(latest?.available ? { latestTag: latest.available.version } : {}),
        ...(prerelease?.available ? { prereleaseTag: prerelease.available.version } : {}),
        ...(latest?.blocked ? { latestBlocked: latest.blocked } : {}),
        ...(prerelease?.blocked ? { prereleaseBlocked: prerelease.blocked } : {}),
      },
      ...(selected ? { selected } : {}),
      ...(previous ? { previous } : {}),
      releases: releases.map((release) => {
        const failure = managedGitResolutionFailure(release.generation);
        return {
          generation: release.generation,
          version: release.version,
          tag: release.tag,
          executable: release.executable,
          ...(release.lfsVersion ? { lfsVersion: release.lfsVersion } : {}),
          installedAt: release.installedAt,
          ...(failure ? { failure } : {}),
        };
      }),
      ...(check
        ? {
          check: {
            checkedAt: check.checkedAt,
            ...(answer?.available
              ? {
                available: {
                  tag: answer.available.tag,
                  version: answer.available.version,
                  generation: answer.available.generation,
                  ...(answer.available.archiveBytes !== undefined
                    ? { archiveBytes: answer.available.archiveBytes }
                    : {}),
                },
              }
              : {}),
            ...(check.error ? { error: check.error } : {}),
          },
        }
        : {}),
      ...(installing ? { installing } : {}),
    };
  }

  /** Releases a profile under this PwrAgent root still names. */
  private protectedManagedGitGenerations(): Set<string> {
    const named = readProfileManagedGitSelections(resolvePwragentRoot());
    // This profile's live config, in case its file is mid-write or elsewhere.
    for (const generation of managedGenerationsNamed(this.configStore.read("applications").git)) {
      named.add(generation);
    }
    return named;
  }

  /**
   * Settings → Git → Updates. Every action is one the operator asked for:
   * nothing here runs on a timer, and only `select` changes which Git runs.
   * Only install, select and remove change the Git list, so only they probe
   * every Git again.
   */
  async managedGitAction(
    request: ManagedGitActionRequest,
  ): Promise<{ snapshot: DesktopSettingsSnapshot; error?: string }> {
    const error = await this.runManagedGitAction(request);
    const changesGit = request.action === "install"
      || request.action === "select"
      || request.action === "remove";
    const snapshot = changesGit
      ? await this.refreshGitDiscovery()
      : await this.readSettingsProjection();
    return { snapshot, ...(error ? { error } : {}) };
  }

  private async runManagedGitAction(request: ManagedGitActionRequest): Promise<string | undefined> {
    if (!managedGitSupported()) return "PwrDrvr Git updates are not available on this platform.";
    try {
      switch (request.action) {
        case "check":
          if (request.ifStale) await this.refreshManagedGitCheckIfStale();
          else await checkManagedGitReleases({ manual: true });
          break;
        case "install": {
          await installManagedGit({ tag: request.tag });
          break;
        }
        case "cancel":
          cancelManagedGitInstall();
          break;
        case "select":
          await this.selectGitRuntime(request.choice);
          break;
        case "remove":
          await removeManagedGitGeneration(request.generation, this.protectedManagedGitGenerations());
          break;
        case "track":
          await this.setManagedGitTrack(request.track);
          break;
      }
      return undefined;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return undefined;
      return error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * A track changes only what Updates offers. Both tracks' answers are
   * already stored, so this writes the track and nothing else: no release
   * check, no download, and the selected Git stays as it is.
   */
  private async setManagedGitTrack(track: unknown): Promise<void> {
    const channel = parseDesktopUpdateChannel(track);
    if (!channel) throw new Error("Not a build track.");
    await this.writeConfigPatchTargeted({ applications: { git: { managedBuildChannel: channel } } });
  }

  /** Settings opening Git asks GitHub at most every few hours. */
  async refreshManagedGitCheckIfStale(): Promise<void> {
    if (!managedGitSupported()) return;
    const check = await readManagedGitCheck();
    if (check && Date.now() - check.checkedAt < MANAGED_GIT_CHECK_TTL_MS) return;
    await checkManagedGitReleases({ manual: false }).catch(() => undefined);
  }

  private async selectGitRuntime(choice: DesktopGitRuntimeChoice): Promise<void> {
    if (readEnvString(this.env, GIT_COMMAND_ENV)) {
      throw new Error(`${GIT_COMMAND_ENV} is set, so it wins over anything chosen here.`);
    }
    if (choice.kind === "managed") {
      // Every check again, signatures included, before this profile runs it.
      noteManagedGitVerified(await verifyManagedGitGeneration(choice.generation));
    }
    const git = this.configStore.read("applications").git;
    const patch = gitRuntimeSelectionPatch(currentGitRuntimeChoice(git), choice);
    await this.writeConfigPatchTargeted({ applications: { git: patch } });
    // Commands already running keep the executable they started with;
    // releases nobody names any more are removed once nothing runs them.
    await pruneManagedGitGenerations(this.protectedManagedGitGenerations()).catch(() => undefined);
  }

  private readConfig(): ConfigReadResult {
    const providers = this.configStore.read("providers");
    const onboarding = this.configStore.read("onboarding");
    const fileStatus = this.configStore.fileStatus();
    return {
      config: structuredClone({
        apiKeys: this.configStore.read("apiKeys"),
        general: this.configStore.read("general").settings,
        onboarding: onboarding.completedSource === "migrated"
          ? {}
          : {
              completed: onboarding.completed,
              ...(onboarding.completedSource
                ? { completedSource: onboarding.completedSource }
                : {}),
            },
        experimental: this.configStore.read("experimental"),
        messaging: this.configStore.read("messaging"),
        federation: this.configStore.read("federation"),
        models: this.configStore.read("models"),
        acpAgents: {
          antigravity: {
            ...providerConfigSection(providers.antigravity),
            ...(providers.antigravity.configured.automationRestrictionDisabled !== undefined
              ? {
                  automationRestrictionDisabled:
                    providers.antigravity.configured.automationRestrictionDisabled,
                }
              : {}),
            ...(providers.antigravity.configured.apiBillingAttestation
              ? {
                  apiBillingAttestation:
                    providers.antigravity.configured.apiBillingAttestation,
                }
              : {}),
          },
          gemini: providerConfigSection(providers.gemini),
          grok: providerConfigSection(providers.grok),
          kimi: providerConfigSection(providers.kimi),
          opencode: providerConfigSection(providers.opencode),
          qwen: providerConfigSection(providers.qwen),
        },
        applications: this.configStore.read("applications"),
        git: this.configStore.read("git"),
        updates: this.configStore.read("updates"),
        worktrees: this.configStore.read("worktrees"),
        ui: this.configStore.read("ui"),
        integratedTerminal: this.configStore.read("integratedTerminal"),
        network: this.configStore.read("network"),
        observability: this.configStore.read("observability"),
        imageUploads: this.configStore.read("imageUploads"),
        research: this.configStore.read("research"),
        factory: this.configStore.read("factory"),
      } satisfies DesktopSettingsConfig),
      ...(fileStatus.kind === "invalid" ? { error: fileStatus.error } : {}),
    };
  }

  private defaultDeveloperMode(): boolean {
    return this.options.defaultDeveloperMode ?? this.env.NODE_ENV !== "production";
  }

  private resolveComposer(
    configValue: string | undefined,
  ): DesktopSettingsValue<DesktopChatReplyComposer> {
    const envValue = readEnvString(this.env, CHAT_REPLY_COMPOSER_ENV);
    if (configValue && !this.loggedObsoleteComposerConfig) {
      this.loggedObsoleteComposerConfig = true;
      settingsLog.warn(
        "experimental.chat_reply_composer is obsolete and ignored; remove it from settings when convenient",
        { configValue },
      );
    }
    if (envValue && !this.loggedObsoleteComposerEnv) {
      this.loggedObsoleteComposerEnv = true;
      settingsLog.warn(
        `${CHAT_REPLY_COMPOSER_ENV} is obsolete and ignored; remove it from the launch environment when convenient`,
        { envValue },
      );
    }

    return {
      value: DESKTOP_CHAT_REPLY_COMPOSER_DEFAULT,
      source: "default",
    };
  }

  /**
   * A launch-time endpoint replaces the whole saved choice, as it does for
   * the exporter itself, so all three values report `env` together.
   */
  private resolveObservabilitySettings(
    config: DesktopSettingsConfig["observability"],
  ): DesktopObservabilitySettingsSnapshot {
    const envEndpoint = this.env[OTLP_EXPORT_ENDPOINT_ENV]?.trim();
    if (envEndpoint) {
      const normalized = normalizeOtlpEndpoint(envEndpoint, {
        allowRemote: this.env[OTLP_EXPORT_ALLOW_REMOTE_ENV]?.trim() === "1",
      });
      const rawInterval = this.env[OTLP_EXPORT_INTERVAL_MS_ENV]?.trim();
      const overriddenByEnv = Object.values(config ?? {}).some((value) => value !== undefined);
      return {
        otlpEnabled: {
          value: normalized.ok,
          source: "env",
          overriddenByEnv,
          ...(normalized.ok ? {} : { error: describeOtlpEndpointRejection(normalized.reason) }),
        },
        otlpEndpoint: {
          value: normalized.ok ? normalized.endpoint : envEndpoint,
          source: "env",
          overriddenByEnv,
        },
        otlpIntervalMs: {
          value: clampOtlpExportIntervalMs(rawInterval ? Number(rawInterval) : undefined),
          source: "env",
          overriddenByEnv,
        },
      };
    }
    const savedEndpoint = config?.otlpEndpoint?.trim()
      ? normalizeOtlpEndpoint(config.otlpEndpoint)
      : undefined;
    return {
      otlpEnabled: {
        value: config?.otlpEnabled ?? false,
        source: config?.otlpEnabled === undefined ? "default" : "config",
      },
      otlpEndpoint: {
        value: config?.otlpEndpoint ?? "",
        source: config?.otlpEndpoint === undefined ? "default" : "config",
        // Export ignores a saved collector it cannot use; say why.
        ...(savedEndpoint && !savedEndpoint.ok
          ? { error: describeOtlpEndpointRejection(savedEndpoint.reason) }
          : {}),
      },
      otlpIntervalMs: {
        value: clampOtlpExportIntervalMs(config?.otlpIntervalMs),
        source: config?.otlpIntervalMs === undefined ? "default" : "config",
      },
    };
  }

  private resolveBoolean(
    configValue: boolean | undefined,
    defaultValue: boolean,
    envKey: string,
  ): DesktopSettingsValue<boolean> {
    const envValue = readEnvBoolean(this.env, envKey);
    if (envValue.value !== undefined) {
      return {
        value: envValue.value,
        source: "env",
        overriddenByEnv: configValue !== undefined,
      };
    }

    return {
      value: configValue ?? defaultValue,
      source: configValue === undefined ? "default" : "config",
      error: envValue.error,
    };
  }

  private resolveConfigBoolean(
    configValue: boolean | undefined,
    defaultValue: boolean,
  ): DesktopSettingsValue<boolean> {
    return {
      value: configValue ?? defaultValue,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveMessagingImageProfile(
    configValue: DesktopMessagingImageProfile | undefined,
  ): DesktopSettingsValue<DesktopMessagingImageProfile> {
    const envValue = readEnvMessagingImageProfile(this.env);
    if (envValue.value) {
      return {
        value: envValue.value,
        source: "env",
        overriddenByEnv: configValue !== undefined,
      };
    }

    return {
      value: configValue ?? "medium",
      source: configValue === undefined ? "default" : "config",
      error: envValue.error,
    };
  }

  private resolveMessagingPdfProfile(
    configValue: DesktopMessagingImageProfile | undefined,
  ): DesktopSettingsValue<DesktopMessagingImageProfile> {
    const envValue = readEnvMessagingPdfProfile(this.env);
    if (envValue.value) {
      return {
        value: envValue.value,
        source: "env",
        overriddenByEnv: configValue !== undefined,
      };
    }

    return {
      value: configValue ?? "high",
      source: configValue === undefined ? "default" : "config",
      error: envValue.error,
    };
  }

  private resolvePastedImageMaxPatches(
    configValue: number | undefined,
  ): DesktopSettingsValue<number> {
    const normalized =
      configValue !== undefined && Number.isFinite(configValue)
        ? Math.max(0, Math.floor(configValue))
        : undefined;
    // Legacy 1024/1536 presets now use the 4096-patch safety limit. Keep the
    // original TOML intact until this setting is explicitly saved.
    const effective = normalized === 1024 || normalized === 1536
      ? DEFAULT_PASTED_IMAGE_MAX_PATCHES
      : normalized;
    return {
      value: effective ?? DEFAULT_PASTED_IMAGE_MAX_PATCHES,
      source: normalized === undefined ? "default" : "config",
    };
  }

  private resolvePrAutoDispatchBudgetNumber(
    configValue: number | undefined,
    defaultValue: number,
    minValue: number,
    maxValue: number,
  ): DesktopSettingsValue<number> {
    const normalized =
      configValue !== undefined && Number.isFinite(configValue)
        ? Math.min(maxValue, Math.max(minValue, Math.floor(configValue)))
        : undefined;
    return {
      value: normalized ?? defaultValue,
      source: normalized === undefined ? "default" : "config",
    };
  }

  private currentAppVersion(): string {
    return this.options.appVersion
      ?? this.options.resolveAppVersion?.()
      ?? "";
  }

  /** Provenance wrapper over the shared resolver — the resolution rule
   *  itself lives in `resolveDesktopUpdateSelection` so this and the
   *  auto-updater's feed cannot drift apart. An axis reads as `"config"`
   *  only when the file supplied it AND the pair is a pin: a value the
   *  resolver re-derived is not something the config chose. */
  private resolveUpdateSelection(updates?: {
    channel?: DesktopUpdateChannel;
    train?: DesktopUpdateTrain;
    selectionSource?: DesktopUpdateSelectionSource;
  }): DesktopUpdateSettingsSnapshot {
    const resolved = resolveDesktopUpdateSelection(
      updates,
      this.currentAppVersion(),
    );
    const pinned = resolved.selectionSource === "user";
    return {
      channel: {
        value: resolved.channel,
        source: pinned && updates?.channel !== undefined ? "config" : "default",
      },
      train: {
        value: resolved.train,
        source: pinned && updates?.train !== undefined ? "config" : "default",
      },
      selectionSource: resolved.selectionSource,
    };
  }

  private resolveAppearanceTheme(
    configValue: DesktopAppearanceTheme | undefined,
  ): DesktopSettingsValue<DesktopAppearanceTheme> {
    return {
      value: configValue ?? DESKTOP_APPEARANCE_THEME_DEFAULT,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveDarkTheme(
    configValue: DesktopDarkTheme | undefined,
  ): DesktopSettingsValue<DesktopDarkTheme> {
    return {
      value: configValue ?? DESKTOP_DARK_THEME_DEFAULT,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveLightTheme(
    configValue: DesktopLightTheme | undefined,
  ): DesktopSettingsValue<DesktopLightTheme> {
    return {
      value: configValue ?? DESKTOP_LIGHT_THEME_DEFAULT,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveAppearanceDensity(
    configValue: DesktopAppearanceDensity | undefined,
  ): DesktopSettingsValue<DesktopAppearanceDensity> {
    return {
      value: configValue ?? DESKTOP_APPEARANCE_DENSITY_DEFAULT,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveTextSize(
    configValue: DesktopTextSize | undefined,
  ): DesktopSettingsValue<DesktopTextSize> {
    return {
      value: configValue ?? DESKTOP_TEXT_SIZE_DEFAULT,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveAppearanceFonts(
    configValue: Partial<DesktopAppearanceFonts> | undefined,
  ): DesktopSettingsValue<DesktopAppearanceFonts> {
    return {
      value: { ...DESKTOP_APPEARANCE_FONTS_DEFAULT, ...configValue },
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveContextMoonStyle(
    configValue: DesktopContextMoonStyle | undefined,
  ): DesktopSettingsValue<DesktopContextMoonStyle> {
    return {
      value: configValue ?? DESKTOP_CONTEXT_MOON_STYLE_DEFAULT,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveFollowUpBehavior(
    configValue: DesktopFollowUpBehavior | undefined,
  ): DesktopSettingsValue<DesktopFollowUpBehavior> {
    return {
      value: configValue ?? DESKTOP_FOLLOW_UP_BEHAVIOR_DEFAULT,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveTerminalDock(
    configValue: DesktopTerminalDock | undefined,
  ): DesktopSettingsValue<DesktopTerminalDock> {
    return {
      value: configValue ?? DESKTOP_TERMINAL_DOCK_DEFAULT,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveIntegratedTerminalWindowsShellValue(
    configValue: DesktopIntegratedTerminalWindowsShell | undefined,
  ): DesktopSettingsValue<DesktopIntegratedTerminalWindowsShell> {
    return {
      value:
        configValue ?? DESKTOP_INTEGRATED_TERMINAL_WINDOWS_SHELL_DEFAULT,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveOnboarding(
    configValue: {
      completed?: boolean;
      completedSource?: DesktopOnboardingCompletedSource;
    } | undefined,
  ): DesktopOnboardingSnapshot {
    // Reader rule: missing `[onboarding]` table is the migration signal.
    // Pre-existing profiles have no marker, so they keep the historical
    // behavior (Codex prewarm runs at startup). A freshly created profile
    // gets `completed = false` written at create time; the wizard flips
    // it to `true` with `completed_source = "wizard"` when done.
    const completedFromConfig = configValue?.completed;
    const sourceFromConfig = configValue?.completedSource;
    const inferredMigrated =
      completedFromConfig === undefined && sourceFromConfig === undefined;
    const completed: DesktopSettingsValue<boolean> =
      completedFromConfig === undefined
        ? { value: inferredMigrated, source: "default" }
        : { value: completedFromConfig, source: "config" };
    const completedSource: DesktopSettingsValue<
      DesktopOnboardingCompletedSource | ""
    > = sourceFromConfig !== undefined
      ? { value: sourceFromConfig, source: "config" }
      : inferredMigrated
        ? { value: "migrated", source: "default" }
        : { value: "", source: "default" };
    return { completed, completedSource };
  }

  private resolveCodexProfileModel(
    configValue: DesktopCodexProfileModel | undefined,
  ): DesktopSettingsValue<DesktopCodexProfileModel> {
    return {
      value: configValue ?? DESKTOP_CODEX_PROFILE_MODEL_DEFAULT,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveFederationSettings(federation: DesktopSettingsConfig["federation"]) {
    return {
      mode: this.resolveFederationMode(federation?.mode),
      protocolMode: {
        value: federation?.protocolMode ?? DESKTOP_FEDERATION_PROTOCOL_MODE_DEFAULT,
        source: federation?.protocolMode === undefined ? "default" : "config",
      } satisfies DesktopSettingsValue<DesktopFederationProtocolMode>,
      directConnections: this.resolveConfigBoolean(federation?.directConnections, false),
      pwrdrvrConnectRoute: {
        value: federation?.pwrdrvrConnectRoute ?? "fallback",
        source: federation?.pwrdrvrConnectRoute === undefined ? "default" : "config",
      } satisfies DesktopSettingsValue<DesktopPwrDrvrConnectRoute>,
      pwrdrvrConnectPhones: this.resolveConfigBoolean(federation?.pwrdrvrConnectPhones, false),
      vpnPreference: {
        value: federation?.vpnPreference ?? "avoid",
        source: federation?.vpnPreference === undefined ? "default" : "config",
      } satisfies DesktopSettingsValue<DesktopFederationVpnPreference>,
      memberRole: this.resolveFederationMemberRole(federation?.memberRole),
      instanceLabel: this.resolveConfigString(federation?.instanceLabel),
      instanceNotes: this.resolveConfigString(federation?.instanceNotes),
      listenHost: this.resolveConfigStringWithDefault(
        federation?.listenHost,
        "127.0.0.1",
      ),
      listenPort: this.resolveConfigNumber(federation?.listenPort, 47830),
      compressionEnabled: this.resolveConfigBoolean(
        federation?.compressionEnabled,
        true,
      ),
      resourceCheckoutsEnabled: this.resolveResourceCheckoutSetting(federation),
      allowRemoteShells: this.resolveConfigBoolean(federation?.allowRemoteShells, true),
      sharePhoneCapacity: this.resolveConfigBoolean(federation?.sharePhoneCapacity, false),
      sharePhoneConnection: this.resolveConfigBoolean(federation?.sharePhoneConnection, false),
      allowPortForwarding: this.resolveConfigBoolean(federation?.allowPortForwarding, false),
      allowFilePush: this.resolveConfigBoolean(federation?.allowFilePush, false),
      allowFilePull: this.resolveConfigBoolean(federation?.allowFilePull, false),
      allowFilePullOutsideThreadDirectories: this.resolveConfigBoolean(federation?.allowFilePullOutsideThreadDirectories, false),
      filePushDirectory: this.resolveConfigString(federation?.filePushDirectory),
      publicUrl: this.resolveConfigString(federation?.publicUrl),
      gatewayUrl: this.resolveConfigString(federation?.gatewayUrl),
      gatewayEndpoints: this.resolveFederationEndpointList(
        federation?.gatewayEndpoints,
        federation?.gatewayUrl,
      ),
      advertisedEndpoints: this.resolveFederationEndpointList(
        federation?.advertisedEndpoints,
      ),
      cloudflareEndpoint: this.resolveConfigString(
        federation?.cloudflareEndpoint,
      ),
      cloudflareMtlsEnabled: this.resolveConfigBoolean(
        federation?.cloudflareMtlsEnabled,
        false,
      ),
      cloudflareAccessServiceAuthEnabled: this.resolveConfigBoolean(
        federation?.cloudflareAccessServiceAuthEnabled,
        false,
      ),
      cloudflareAccessOAuthEnabled: this.resolveConfigBoolean(
        federation?.cloudflareAccessOAuthEnabled,
        false,
      ),
    };
  }

  private resolveFederationMemberRole(
    configValue: FederationPeerRole | undefined,
  ): DesktopSettingsValue<FederationPeerRole> {
    return {
      value: configValue ?? "full",
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveFederationMode(
    configValue: DesktopFederationMode | undefined,
  ): DesktopSettingsValue<DesktopFederationMode> {
    return {
      value: configValue ?? DESKTOP_FEDERATION_MODE_DEFAULT,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveFederationEndpointList(
    configValue: string[] | undefined,
    fallbackUrl?: string,
  ): DesktopSettingsValue<string[]> {
    const configured = configValue
      ?.map((endpoint) => endpoint.trim())
      .filter((endpoint) => endpoint.length > 0);
    if (configured && configured.length > 0) {
      return { value: configured, source: "config" };
    }
    const fallback = fallbackUrl?.trim();
    if (fallback) {
      return { value: [fallback], source: "config" };
    }
    return { value: [], source: "default" };
  }

  private resolveNumber(
    configValue: number | undefined,
    defaultValue: number,
    envKey: string,
  ): DesktopSettingsValue<number> {
    const envValue = readEnvInteger(this.env, envKey);
    if (envValue.value !== undefined) {
      return {
        value: envValue.value,
        source: "env",
        overriddenByEnv: configValue !== undefined,
      };
    }

    return {
      value: configValue ?? defaultValue,
      source: configValue === undefined ? "default" : "config",
      error: envValue.error,
    };
  }

  private resolveClampedNumber(
    configValue: number | undefined,
    defaultValue: number,
    envKey: string,
    maxValue: number,
  ): DesktopSettingsValue<number> {
    const envValue = readEnvInteger(this.env, envKey);
    if (envValue.value !== undefined) {
      return {
        value: clampInteger(envValue.value, maxValue),
        source: "env",
        overriddenByEnv: configValue !== undefined,
      };
    }

    return {
      value: clampInteger(configValue ?? defaultValue, maxValue),
      source: configValue === undefined ? "default" : "config",
      error: envValue.error,
    };
  }

  private resolveHotCpuHeapSnapshotLimit(
    configValue: number | undefined,
    canonicalValue?: number,
  ): DesktopSettingsValue<number> {
    if (canonicalValue !== undefined) return { value: canonicalValue, source: "config" };
    const rounded =
      configValue === undefined
        ? DEFAULT_HOT_CPU_HEAP_SNAPSHOT_LIMIT
        : Math.round(configValue);
    return {
      value: Math.min(
        Math.max(rounded, MIN_HOT_CPU_HEAP_SNAPSHOT_LIMIT),
        MAX_HOT_CPU_HEAP_SNAPSHOT_LIMIT,
      ),
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveHotCpuProfileStartDelayMs(
    configValue: DesktopHotCpuProfileStartDelayMs | undefined,
  ): DesktopSettingsValue<DesktopHotCpuProfileStartDelayMs> {
    return {
      value: configValue ?? DESKTOP_HOT_CPU_PROFILE_START_DELAY_DEFAULT_MS,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveDefaultMergeMethodValue(
    configValue: ThreadTodoMergeMethod | undefined,
  ): DesktopSettingsValue<ThreadTodoMergeMethod> {
    return {
      value: configValue ?? DEFAULT_THREAD_TODO_MERGE_METHOD,
      source: configValue === undefined ? "default" : "config",
    };
  }

  /** How threads ask for attention and move in the lists; all default on. */
  private resolveThreadSwitches(general: DesktopSettingsConfig["general"]) {
    return {
      // Default on: with the Attention lens ranked by turn start, leaving
      // this off would park a long-running turn below a short one that
      // started later, which reads oddly for a review queue.
      attentionPromoteOnTurnEnd: this.resolveConfigBoolean(
        general?.attentionPromoteOnTurnEnd,
        true,
      ),
      // Default on: a held wait stops other threads, and the thread that
      // asks may be nowhere on screen.
      operatorRequestNotices: this.resolveConfigBoolean(
        general?.operatorRequestNotices,
        true,
      ),
      // Default on: a pin means "not done with this", and a pin that sinks
      // below newer threads in Updated or Created is easy to forget.
      pinnedThreadsOnTop: this.resolveConfigBoolean(
        general?.pinnedThreadsOnTop,
        true,
      ),
      // Default on: a review is usually started to be acted on, and the
      // point of Auto-fix is that nobody has to come back to send it.
      autoFixReviews: this.resolveConfigBoolean(
        general?.autoFixReviews,
        true,
      ),
      followUpBehavior: this.resolveFollowUpBehavior(general?.followUpBehavior),
    };
  }

  private resolveHotCpuProfilingCaptureRules(general: DesktopSettingsConfig["general"]) {
    const options = {
      captureRules: general?.hotCpuProfilingCaptureRules,
      triggerMode: general?.hotCpuProfilingTriggerMode,
      slowburnThresholdPercent: general?.hotCpuProfilingSlowburnThresholdPercent,
    };
    const { configured, plan: effective } = resolveHotCpuRules(options, this.env);
    const hasEnv = Object.keys(effective.overrides).length > 0;
    const hasConfig = Object.values(options).some((value) => value !== undefined);
    const source = hasEnv ? "env" as const : hasConfig ? "config" as const : "default" as const;
    return {
      value: configured,
      effective,
      source,
      overriddenByEnv: hasEnv && hasConfig,
    };
  }

  private resolveHotCpuProfileTriggerMode(
    configValue: DesktopHotCpuProfileTriggerMode | undefined,
  ): DesktopSettingsValue<DesktopHotCpuProfileTriggerMode> {
    return {
      value: configValue ?? DESKTOP_HOT_CPU_PROFILE_TRIGGER_MODE_DEFAULT,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveHotCpuSlowburnThresholdPercent(
    configValue: number | undefined,
    canonicalValue?: number,
  ): DesktopSettingsValue<number> {
    if (canonicalValue !== undefined) return { value: canonicalValue, source: "config" };
    const rounded =
      configValue === undefined
        ? DESKTOP_HOT_CPU_PROFILE_SLOWBURN_THRESHOLD_DEFAULT_PERCENT
        : Math.round(configValue);
    return {
      value: Math.min(Math.max(rounded, 1), 100),
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveString(
    configValue: string | undefined,
    envKey: string,
  ): DesktopSettingsValue<string> {
    const envValue = readEnvString(this.env, envKey);
    if (envValue !== undefined) {
      return {
        value: envValue,
        source: "env",
        overriddenByEnv: configValue !== undefined,
      };
    }

    return {
      value: configValue ?? "",
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveStringWithDefault(
    configValue: string | undefined,
    defaultValue: string,
    envKey: string,
  ): DesktopSettingsValue<string> {
    const envValue = readEnvString(this.env, envKey);
    if (envValue !== undefined) {
      return {
        value: envValue,
        source: "env",
        overriddenByEnv: configValue !== undefined,
      };
    }

    return {
      value: configValue ?? defaultValue,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveSlackInboundMode(
    configValue: "socket" | "events" | undefined,
  ): DesktopSettingsValue<"socket" | "events"> {
    const envValue = readEnvString(this.env, SLACK_INBOUND_MODE_ENV);
    if (envValue === "socket" || envValue === "events") {
      return {
        value: envValue,
        source: "env",
        overriddenByEnv: configValue !== undefined,
      };
    }

    return {
      value: configValue ?? "socket",
      source: configValue === undefined ? "default" : "config",
      ...(envValue !== undefined
        ? { error: `Invalid Slack inbound mode for ${SLACK_INBOUND_MODE_ENV}` }
        : {}),
    };
  }

  private resolveFeishuTenantRegion(
    configValue: "feishu" | "lark" | undefined,
  ): DesktopSettingsValue<"feishu" | "lark"> {
    const envValue = readEnvString(this.env, FEISHU_TENANT_REGION_ENV);
    if (envValue === "feishu" || envValue === "lark") {
      return {
        value: envValue,
        source: "env",
        overriddenByEnv: configValue !== undefined,
      };
    }

    return {
      value: configValue ?? "feishu",
      source: configValue === undefined ? "default" : "config",
      ...(envValue !== undefined
        ? { error: `Invalid Feishu tenant region for ${FEISHU_TENANT_REGION_ENV}` }
        : {}),
    };
  }

  private resolveFeishuInboundMode(
    configValue: "persistent" | "webhook" | undefined,
  ): DesktopSettingsValue<"persistent" | "webhook"> {
    const envValue = readEnvString(this.env, FEISHU_INBOUND_MODE_ENV);
    if (envValue === "persistent" || envValue === "webhook") {
      return {
        value: envValue,
        source: "env",
        overriddenByEnv: configValue !== undefined,
      };
    }

    return {
      value: configValue ?? "persistent",
      source: configValue === undefined ? "default" : "config",
      ...(envValue !== undefined
        ? { error: `Invalid Feishu / Lark inbound mode for ${FEISHU_INBOUND_MODE_ENV}` }
        : {}),
    };
  }

  private resolveFeishuTenantUrl(
    configValue: string | undefined,
    tenantRegion: "feishu" | "lark",
  ): DesktopSettingsValue<string> {
    const envValue = readEnvString(this.env, FEISHU_TENANT_URL_ENV);
    if (envValue !== undefined) {
      return {
        value: envValue,
        source: "env",
        overriddenByEnv: configValue !== undefined,
      };
    }
    if (
      configValue === FEISHU_DEFAULT_TENANT_URL ||
      configValue === LARK_DEFAULT_TENANT_URL ||
      configValue === feishuTenantUrlForRegion(tenantRegion)
    ) {
      return {
        value: "",
        source: "default",
      };
    }

    return {
      value: configValue ?? "",
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveFeishuCallbackBaseUrl(
    configValue: string | undefined,
    envKey: string,
  ): DesktopSettingsValue<string> {
    const envValue = readEnvString(this.env, envKey);
    if (envValue !== undefined) {
      return {
        value: envValue,
        source: "env",
        overriddenByEnv: configValue !== undefined,
      };
    }
    if (configValue === FEISHU_DEFAULT_CALLBACK_BASE_URL) {
      return {
        value: "",
        source: "default",
      };
    }

    return {
      value: configValue ?? "",
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveConfigString(
    configValue: string | undefined,
  ): DesktopSettingsValue<string> {
    return {
      value: configValue ?? "",
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveConfigStringWithDefault(
    configValue: string | undefined,
    defaultValue: string,
  ): DesktopSettingsValue<string> {
    return {
      value: configValue ?? defaultValue,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveConfigNumber(
    configValue: number | undefined,
    defaultValue: number,
  ): DesktopSettingsValue<number> {
    return {
      value: configValue ?? defaultValue,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveBoundedConfigInteger(
    configValue: number | undefined,
    defaultValue: number,
    minValue: number,
    maxValue: number,
  ): DesktopSettingsValue<number> {
    const normalized =
      configValue !== undefined && Number.isFinite(configValue)
        ? Math.min(maxValue, Math.max(minValue, Math.round(configValue)))
        : undefined;
    return {
      value: normalized ?? defaultValue,
      source: normalized === undefined ? "default" : "config",
    };
  }

  private resolveBoundedConfigAmount(
    configValue: number | undefined,
    defaultValue: number,
    minValue: number,
    maxValue: number,
  ): DesktopSettingsValue<number> {
    const normalized =
      configValue !== undefined && Number.isFinite(configValue)
        ? Math.min(
            maxValue,
            Math.max(minValue, Math.round(configValue * 100) / 100),
          )
        : undefined;
    return {
      value: normalized ?? defaultValue,
      source: normalized === undefined ? "default" : "config",
    };
  }

  private resolveToolUpdateMode(
    configValue: MessagingToolUpdateMode | undefined,
    defaultValue: MessagingToolUpdateMode = "show_some",
  ): DesktopSettingsValue<MessagingToolUpdateMode> {
    return {
      value: configValue ?? defaultValue,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveConfigFullAccessWarningPolicy(
    configValue: DesktopMessagingFullAccessWarningGlobalPolicy | undefined,
  ): DesktopSettingsValue<DesktopMessagingFullAccessWarningGlobalPolicy> {
    return {
      value: configValue ?? "dismissable",
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveConfigMessagingResponseMode(
    configValue: DesktopMessagingResponseMode | undefined,
    defaultValue: DesktopMessagingResponseMode,
  ): DesktopSettingsValue<DesktopMessagingResponseMode> {
    return {
      value: configValue ?? defaultValue,
      source: configValue === undefined ? "default" : "config",
    };
  }

  // Locked-down defaults: a fresh Slack setup responds to no one until the
  // operator pairs/approves a team, channel, and/or user. Adding entries no
  // longer silently flips the mode — the mode is an explicit choice.
  private resolveSlackTeamAuthorizationMode(
    configValue: DesktopMessagingAuthorizationMode | undefined,
  ): DesktopSettingsValue<DesktopMessagingAuthorizationMode> {
    return {
      value: configValue ?? SLACK_TEAM_AUTHORIZATION_MODE_DEFAULT,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveSlackChannelAuthorizationMode(
    configValue: DesktopMessagingAuthorizationMode | undefined,
  ): DesktopSettingsValue<DesktopMessagingAuthorizationMode> {
    return {
      value: configValue ?? SLACK_CHANNEL_AUTHORIZATION_MODE_DEFAULT,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveSlackDmAccessMode(
    configValue: DesktopMessagingSlackDmAccessMode | undefined,
  ): DesktopSettingsValue<DesktopMessagingSlackDmAccessMode> {
    return {
      value: configValue ?? SLACK_DM_ACCESS_MODE_DEFAULT,
      source: configValue === undefined ? "default" : "config",
    };
  }

  /**
   * Last recorded Codex-side activation result. Absent on a profile that has
   * never tried to activate, which reads as "no claim either way" rather than
   * as a failure.
   */
  /** The profile's Token Miser state, the registry's `state/token-miser`. */
  private tokenMiserStateDir(): string {
    return path.join(path.dirname(this.configPath), "state", "token-miser");
  }

  private async readTokenMiserActivation(): Promise<
    TokenMiserActivationStatus | undefined
  > {
    try {
      const raw = await readFile(
        path.join(this.tokenMiserStateDir(), TOKEN_MISER_ACTIVATION_FILENAME),
        "utf8",
      );
      const parsed = JSON.parse(raw) as TokenMiserActivationStatus;
      if (parsed.state !== "active" && parsed.state !== "unavailable") {
        return undefined;
      }
      return parsed;
    } catch {
      return undefined;
    }
  }

  private resolveSlackChannelUserAccessMode(
    configValue: DesktopMessagingSlackChannelUserAccessMode | undefined,
  ): DesktopSettingsValue<DesktopMessagingSlackChannelUserAccessMode> {
    return {
      value: configValue ?? SLACK_CHANNEL_USER_ACCESS_MODE_DEFAULT,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveSlackGroupDmAccessMode(
    configValue: DesktopMessagingSlackGroupDmAccessMode | undefined,
  ): DesktopSettingsValue<DesktopMessagingSlackGroupDmAccessMode> {
    return {
      value: configValue ?? SLACK_GROUP_DM_ACCESS_MODE_DEFAULT,
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveWorktrees(
    configValue: DesktopWorktreeStorageLocation | undefined,
    baseDirectoryValue?: string,
  ): {
    storage: DesktopSettingsValue<DesktopWorktreeStorageLocation>;
    effectivePath: string;
    baseDirectory?: string;
  } {
    const envValue = readEnvWorktreeStorage(this.env);
    const resolved: DesktopSettingsValue<DesktopWorktreeStorageLocation> =
      envValue.value !== undefined
        ? {
            value: envValue.value,
            source: "env",
            overriddenByEnv: configValue !== undefined,
          }
        : {
            value: configValue ?? DESKTOP_WORKTREE_STORAGE_DEFAULT,
            source: configValue === undefined ? "default" : "config",
            error: envValue.error,
          };
    const baseDirectory = baseDirectoryValue?.trim() || undefined;
    return {
      storage: resolved,
      effectivePath:
        resolved.value === "user-home"
          ? toForwardSlashes(baseDirectory ?? userHomeWorktreesRoot())
          : ".worktrees",
      // Availability is checked on demand (settings:worktree-folder), never
      // here: a stat on a stale network mount would block the main process.
      ...(baseDirectory ? { baseDirectory } : {}),
    };
  }

  private resolveList(
    configValue: DesktopAuthorizedContact[] | undefined,
    envKey: string,
  ): DesktopSettingsValue<DesktopAuthorizedContact[]> {
    const envValue = readEnvList(this.env, envKey);
    if (envValue !== undefined) {
      return {
        value: envValue.map((id) => ({ id, displayName: "" })),
        source: "env",
        overriddenByEnv: configValue !== undefined,
      };
    }

    return {
      value: configValue ?? [],
      source: configValue === undefined ? "default" : "config",
    };
  }

  private resolveConfigList(
    configValue: DesktopAuthorizedContact[] | undefined,
  ): DesktopSettingsValue<DesktopAuthorizedContact[]> {
    return {
      value: configValue ?? [],
      source: configValue === undefined ? "default" : "config",
    };
  }

  private async readSecretState(
    secret: DesktopSettingsSecretName,
    envKey: string | undefined,
    storageAvailable: boolean,
  ): Promise<DesktopSettingsSecretState> {
    // The profile database is shared by processes. Sample presence for every
    // projection so a secret created outside Settings cannot stay cached as
    // absent; secret values themselves are never read here.
    const state = await this.loadSecretState(secret, envKey, storageAvailable);
    this.configStore.recordSecretPresence(secret, state);
    return state;
  }

  private async loadSecretState(
    secret: DesktopSettingsSecretName,
    envKey: string | undefined,
    storageAvailable: boolean,
  ): Promise<DesktopSettingsSecretState> {
    if (envKey && readEnvString(this.env, envKey)) {
      return {
        configured: true,
        source: "env",
        writable: false,
        overriddenByEnv: true,
      };
    }

    const storageState = this.options.secretStore.describe();
    if (!storageAvailable) {
      return {
        configured: false,
        source: "unset",
        writable: false,
        unavailableReason: storageState.unavailableReason,
      };
    }

    try {
      const configured = await this.options.secretStore.hasSecret(secret);
      const accessError = this.options.secretStore.getSecretAccessError?.(secret);
      return {
        configured,
        source: configured ? "keychain" : "unset",
        writable: true,
        ...(accessError ? { unavailableReason: accessError } : {}),
      };
    } catch (error) {
      return {
        configured: false,
        source: "unset",
        writable: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private readonly apiKeyAuthErrors = new Map<
    string,
    { valueSha256Prefix: string; error: ApiKeyLastAuthError }
  >();
  /** Serializes vault read-modify-write mutations so concurrent calls never clobber `[[api_keys.keys]]`. */
  private apiKeyMutationTail: Promise<unknown> = Promise.resolve();

  private runApiKeyMutation<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.apiKeyMutationTail.then(fn, fn);
    this.apiKeyMutationTail = next.then(() => undefined, () => undefined);
    return next;
  }

  /** Read the current named API key metadata records from config. */
  readApiKeyRecords(): ApiKeyRecord[] {
    return [...(this.configStore.read("apiKeys").keys ?? [])];
  }

  /** Record an in-memory auth failure for a named key; cleared automatically when rotated. */
  recordApiKeyAuthError(
    keyId: string,
    error: Omit<ApiKeyLastAuthError, "at"> & { at?: string },
  ): void {
    const record = this.readApiKeyRecords().find((entry) => entry.id === keyId);
    if (!record) return;
    this.apiKeyAuthErrors.set(keyId, {
      valueSha256Prefix: record.valueSha256Prefix,
      error: {
        ...error,
        at: error.at ?? new Date(this.now()).toISOString(),
      },
    });
  }

  clearApiKeyAuthError(keyId: string): void {
    this.apiKeyAuthErrors.delete(keyId);
  }

  private async readEmbeddingSettingsProjection(config: ConfigReadResult["config"]) {
    const embeddings = config.models?.embeddings;
    const settings = resolveEmbeddingSettings(embeddings);
    const key = settings ? eligibleEmbeddingKey(settings, config.apiKeys?.keys ?? []) : undefined;
    const embeddingsKeyPresent = Boolean(settings && key
      && await this.hasBoundApiKey("embeddings", key.id, settings.endpoint));
    return {
      embeddings,
      embeddingsKeyPresent,
      embeddingsConfigurationId: settings ? embeddingConfigurationId(settings, key, embeddingsKeyPresent) : undefined,
    };
  }

  readEmbeddingConfigurationId(): string | undefined {
    const settings = resolveEmbeddingSettings(this.readModelsConfig().embeddings);
    if (!settings) return undefined;
    const key = eligibleEmbeddingKey(settings, this.readApiKeyRecords());
    return embeddingConfigurationId(settings, key, key ? this.hasNamedApiKeySecretSync(key.id) : false);
  }

  hasNamedApiKeySecretSync(keyId: string): boolean {
    try {
      return this.options.secretStore.hasSecretSync?.(apiKeySecretName(keyId)) ?? false;
    } catch {
      return false;
    }
  }

  /** Resolve a specific named key by id, validating eligibility for `feature` (and optional endpoint origin). */
  async resolveNamedApiKeyById(
    keyId: string,
    feature?: ApiKeyFeatureId,
    endpointUrl?: string,
  ): Promise<string | undefined> {
    const record = this.readApiKeyRecords().find((entry) => entry.id === keyId);
    if (!record) return undefined;
    if (feature && !evaluateApiKeyEligibility(record, feature, endpointUrl).eligible) {
      return undefined;
    }
    return await this.options.secretStore.getSecret(apiKeySecretName(record.id));
  }

  private findEligibleBoundKeyRecord(
    feature: ApiKeyFeatureId,
    keyId: string | undefined,
    endpointUrl?: string,
  ): ApiKeyRecord | undefined {
    if (!keyId) return undefined;
    const record = this.readApiKeyRecords().find((entry) => entry.id === keyId);
    if (!record) return undefined;
    return evaluateApiKeyEligibility(record, feature, endpointUrl).eligible
      ? record
      : undefined;
  }

  private async hasBoundApiKey(
    feature: ApiKeyFeatureId,
    keyId: string | undefined,
    endpointUrl?: string,
  ): Promise<boolean> {
    const record = this.findEligibleBoundKeyRecord(feature, keyId, endpointUrl);
    if (!record) return false;
    return await this.options.secretStore
      .hasSecret(apiKeySecretName(record.id))
      .catch(() => false);
  }

  private async resolveBoundApiKey(
    feature: ApiKeyFeatureId,
    keyId: string | undefined,
    endpointUrl?: string,
  ): Promise<string | undefined> {
    const record = this.findEligibleBoundKeyRecord(feature, keyId, endpointUrl);
    if (!record) return undefined;
    return await this.options.secretStore.getSecret(apiKeySecretName(record.id));
  }

  private resolveBoundApiKeySync(
    feature: ApiKeyFeatureId,
    keyId: string | undefined,
    endpointUrl?: string,
  ): string | undefined {
    const record = this.findEligibleBoundKeyRecord(feature, keyId, endpointUrl);
    if (!record) return undefined;
    return this.options.secretStore.getSecretSync?.(apiKeySecretName(record.id)) || undefined;
  }

  private async buildApiKeysSnapshot(
    config: DesktopSettingsConfig,
    secretStoreAvailable: boolean,
    legacySlots: LegacyApiKeySlotStatus,
  ): Promise<DesktopApiKeysSnapshot> {
    const records = config.apiKeys?.keys ?? [];
    if (records.length === 0) {
      return { keys: [], legacySlots };
    }
    const bindingsByKeyId = indexApiKeyBindings(config);
    const hasSecretSync = this.options.secretStore.hasSecretSync?.bind(this.options.secretStore);
    const keys = await Promise.all(records.map(async (record): Promise<DesktopApiKeySnapshotEntry> => {
      const slot = apiKeySecretName(record.id);
      let secretStored = false;
      let secretError: string | undefined;
      if (secretStoreAvailable) {
        try {
          secretStored = hasSecretSync
            ? hasSecretSync(slot)
            : await this.options.secretStore.hasSecret(slot);
          secretError = this.options.secretStore.getSecretAccessError?.(slot);
        } catch (error) {
          secretError = error instanceof Error ? error.message : String(error);
        }
      }
      const authErrorEntry = this.apiKeyAuthErrors.get(record.id);
      const lastAuthError =
        authErrorEntry && authErrorEntry.valueSha256Prefix === record.valueSha256Prefix
          ? authErrorEntry.error
          : undefined;
      if (authErrorEntry && !lastAuthError) {
        this.apiKeyAuthErrors.delete(record.id);
      }
      return {
        ...record,
        secretStored,
        ...(secretError ? { secretError } : {}),
        ...(lastAuthError ? { lastAuthError } : {}),
        boundFeatures: bindingsByKeyId.get(record.id) ?? [],
      };
    }));
    return { keys, legacySlots };
  }

  private async readLegacySlotsForAutoBind(): Promise<LegacyApiKeySlotStatus> {
    const has = (secret: DesktopSettingsSecretName) =>
      this.options.secretStore.hasSecret(secret).catch(() => false);
    const [audio, openaiDec, jev, local, mathos, codexIds] = await Promise.all([
      has("openaiTranscriptionApiKey"),
      has("openaiDecisionsApiKey"),
      has("typesafeJevApiKey"),
      has("decisionLocalApiKey"),
      has("mathosPlatformApiKey"),
      this.readCodexModelProviderKeyIds(),
    ]);
    return {
      audioTranscription: audio,
      openaiDecisions: openaiDec,
      decisionJev: jev,
      decisionLocal: local,
      researchMathos: mathos,
      codexModelProviderIds: [...codexIds],
    };
  }

  /** Create a new named API key: encrypts secret in `state.db`, writes non-secret metadata + optional bindings to `config.toml`. */
  async createApiKey(request: CreateApiKeyRequest): Promise<ApiKeyMutationResponse> {
    return await this.runApiKeyMutation(async () => await this.createApiKeyLocked(request));
  }

  private async createApiKeyLocked(request: CreateApiKeyRequest): Promise<ApiKeyMutationResponse> {
    if (!isApiKeyProvider(request.provider)) {
      throw new Error("Choose a valid API key provider.");
    }
    const existing = this.readApiKeyRecords();
    if (existing.length >= API_KEY_MAX_COUNT) {
      throw new Error(`You can store at most ${API_KEY_MAX_COUNT} API keys in one profile.`);
    }
    const valueProblem = validateApiKeyRawValue(request.value);
    if (valueProblem) throw new Error(valueProblem);
    const trimmedValue = request.value.trim();

    const nameProblem = validateApiKeyName(request.name, request.provider, existing);
    if (nameProblem) throw new Error(nameProblem);
    const noteProblem = validateApiKeyNote(request.note);
    if (noteProblem) throw new Error(noteProblem);

    const orgProblem = request.provider === "openai"
      ? validateOpenAiDashboardId(request.organizationId)
      : undefined;
    if (orgProblem) throw new Error(`Organization ID: ${orgProblem}`);
    const projProblem = request.provider === "openai"
      ? validateOpenAiDashboardId(request.projectId)
      : undefined;
    if (projProblem) throw new Error(`Project ID: ${projProblem}`);

    const baseUrlResult = request.provider === "custom"
      ? validateApiKeyBaseUrl(request.baseUrl)
      : { ok: true as const, value: undefined };
    if (!baseUrlResult.ok) throw new Error(baseUrlResult.error);

    let expiresAt = request.expiresAt ? normalizeApiKeyExpiresAt(request.expiresAt) : undefined;
    if (request.expiresAt && !expiresAt) {
      throw new Error("Enter a valid expiration date (YYYY-MM-DD or RFC3339).");
    }
    let expiresAtSource = expiresAt ? (request.expiresAtSource ?? "user") : undefined;
    if (!expiresAt) {
      const jwtExpiry = detectJwtExpiresAt(trimmedValue);
      if (jwtExpiry) {
        expiresAt = jwtExpiry;
        expiresAtSource = "detected";
      }
    }

    const allowedFeatures = filterAllowedFeaturesForProvider(
      request.provider,
      request.allowedFeatures,
    );
    const id = `ak_${randomBytes(12).toString("base64url")}`;
    const nowIso = new Date(this.now()).toISOString();
    const record: ApiKeyRecord = {
      id,
      provider: request.provider,
      name: request.name.trim(),
      ...(request.note?.trim() ? { note: request.note.trim() } : {}),
      fingerprint: deriveApiKeyFingerprint(trimmedValue),
      valueSha256Prefix: computeApiKeySha256Prefix(trimmedValue),
      ...(request.provider === "openai" && request.organizationId?.trim()
        ? { organizationId: request.organizationId.trim() }
        : {}),
      ...(request.provider === "openai" && request.projectId?.trim()
        ? { projectId: request.projectId.trim() }
        : {}),
      ...(baseUrlResult.value ? { baseUrl: baseUrlResult.value } : {}),
      ...(expiresAt ? { expiresAt, expiresAtSource } : {}),
      allowedFeatures,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    // Store encrypted secret first so an unavailable keychain fails cleanly before touching TOML.
    const slot = apiKeySecretName(id);
    await this.options.secretStore.setSecret(slot, trimmedValue);
    try {
      const currentConfig = this.readCurrentConfigObject();
      const legacySlots = await this.readLegacySlotsForAutoBind();
      const { patch: bindPatch } = request.bindFeatures?.length
        ? buildBindFeaturesPatch(currentConfig, record, request.bindFeatures, legacySlots)
        : { patch: {} };
      await this.writeConfigPatchTargeted({
        ...bindPatch,
        apiKeys: { keys: [...existing, record] },
      });
    } catch (error) {
      await this.options.secretStore.deleteSecret(slot).catch(() => undefined);
      throw error;
    }

    const snapshot = await this.readSettingsProjection();
    if (isOpenCodeStandaloneVaultRecord(record)) {
      this.emitOpenCodeVaultConfigChanged();
    }
    this.emitOutpostModelProxySecretsChanged();
    const key = snapshot.apiKeys?.keys.find((entry) => entry.id === id);
    return { key, snapshot };
  }

  /** Update non-secret metadata for an existing named key and clear any bindings invalidated by the change. */
  async updateApiKey(request: UpdateApiKeyRequest): Promise<ApiKeyMutationResponse> {
    return await this.runApiKeyMutation(async () => await this.updateApiKeyLocked(request));
  }

  private async updateApiKeyLocked(request: UpdateApiKeyRequest): Promise<ApiKeyMutationResponse> {
    const existing = this.readApiKeyRecords();
    const index = existing.findIndex((entry) => entry.id === request.id);
    if (index === -1) throw new Error("API key not found.");
    const current = existing[index]!;

    const nextName = request.name !== undefined ? request.name.trim() : current.name;
    const nameProblem = validateApiKeyName(nextName, current.provider, existing, current.id);
    if (nameProblem) throw new Error(nameProblem);

    const nextNote = request.note === null
      ? undefined
      : request.note !== undefined
        ? request.note.trim() || undefined
        : current.note;
    const noteProblem = validateApiKeyNote(nextNote);
    if (noteProblem) throw new Error(noteProblem);

    const nextOrg = current.provider === "openai"
      ? request.organizationId === null
        ? undefined
        : request.organizationId !== undefined
          ? request.organizationId.trim() || undefined
          : current.organizationId
      : undefined;
    const orgProblem = validateOpenAiDashboardId(nextOrg);
    if (orgProblem) throw new Error(`Organization ID: ${orgProblem}`);

    const nextProj = current.provider === "openai"
      ? request.projectId === null
        ? undefined
        : request.projectId !== undefined
          ? request.projectId.trim() || undefined
          : current.projectId
      : undefined;
    const projProblem = validateOpenAiDashboardId(nextProj);
    if (projProblem) throw new Error(`Project ID: ${projProblem}`);

    let nextBaseUrl = current.baseUrl;
    if (current.provider === "custom" && request.baseUrl !== undefined) {
      if (request.baseUrl === null || !request.baseUrl.trim()) {
        nextBaseUrl = undefined;
      } else {
        const validated = validateApiKeyBaseUrl(request.baseUrl);
        if (!validated.ok) throw new Error(validated.error);
        nextBaseUrl = validated.value;
      }
    }

    let nextExpiresAt = current.expiresAt;
    let nextExpiresAtSource = current.expiresAtSource;
    if (request.expiresAt === null) {
      nextExpiresAt = undefined;
      nextExpiresAtSource = undefined;
    } else if (request.expiresAt !== undefined) {
      if (!request.expiresAt.trim()) {
        nextExpiresAt = undefined;
        nextExpiresAtSource = undefined;
      } else {
        const normalized = normalizeApiKeyExpiresAt(request.expiresAt);
        if (!normalized) throw new Error("Enter a valid expiration date (YYYY-MM-DD or RFC3339).");
        nextExpiresAt = normalized;
        nextExpiresAtSource = request.expiresAtSource ?? "user";
      }
    }

    const nextAllowed = request.allowedFeatures !== undefined
      ? filterAllowedFeaturesForProvider(current.provider, request.allowedFeatures)
      : current.allowedFeatures;

    const updated: ApiKeyRecord = {
      ...current,
      name: nextName,
      ...(nextNote ? { note: nextNote } : { note: undefined }),
      ...(nextOrg ? { organizationId: nextOrg } : { organizationId: undefined }),
      ...(nextProj ? { projectId: nextProj } : { projectId: undefined }),
      ...(nextBaseUrl ? { baseUrl: nextBaseUrl } : { baseUrl: undefined }),
      ...(nextExpiresAt
        ? { expiresAt: nextExpiresAt, expiresAtSource: nextExpiresAtSource ?? "user" }
        : { expiresAt: undefined, expiresAtSource: undefined }),
      allowedFeatures: nextAllowed,
      updatedAt: new Date(this.now()).toISOString(),
    };
    // Strip explicit undefined fields cleanly
    const cleanUpdated: ApiKeyRecord = {
      id: updated.id,
      provider: updated.provider,
      name: updated.name,
      ...(updated.note ? { note: updated.note } : {}),
      fingerprint: updated.fingerprint,
      valueSha256Prefix: updated.valueSha256Prefix,
      ...(updated.organizationId ? { organizationId: updated.organizationId } : {}),
      ...(updated.projectId ? { projectId: updated.projectId } : {}),
      ...(updated.baseUrl ? { baseUrl: updated.baseUrl } : {}),
      ...(updated.expiresAt ? { expiresAt: updated.expiresAt, expiresAtSource: updated.expiresAtSource } : {}),
      allowedFeatures: updated.allowedFeatures,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
    };

    const nextKeys = existing.map((entry, idx) => (idx === index ? cleanUpdated : entry));
    const currentConfig = this.readCurrentConfigObject();
    const { patch: unbindPatch } = buildClearInvalidBindingsPatch(
      currentConfig,
      current.id,
      cleanUpdated,
    );
    await this.writeConfigPatchTargeted({
      ...unbindPatch,
      apiKeys: { keys: nextKeys },
    });
    if (isOpenCodeStandaloneVaultRecord(current) || isOpenCodeStandaloneVaultRecord(cleanUpdated)) {
      this.emitOpenCodeVaultConfigChanged();
    }
    this.emitOutpostModelProxySecretsChanged();
    const snapshot = await this.readSettingsProjection();
    return {
      key: snapshot.apiKeys?.keys.find((entry) => entry.id === current.id),
      snapshot,
    };
  }

  /** Rotate a named key's secret in place without breaking feature bindings, clearing stale auth errors. */
  async rotateApiKey(request: RotateApiKeyRequest): Promise<ApiKeyMutationResponse> {
    return await this.runApiKeyMutation(async () => await this.rotateApiKeyLocked(request));
  }

  private async rotateApiKeyLocked(request: RotateApiKeyRequest): Promise<ApiKeyMutationResponse> {
    const existing = this.readApiKeyRecords();
    const index = existing.findIndex((entry) => entry.id === request.id);
    if (index === -1) throw new Error("API key not found.");
    const current = existing[index]!;

    const valueProblem = validateApiKeyRawValue(request.value);
    if (valueProblem) throw new Error(valueProblem);
    const trimmedValue = request.value.trim();

    const newShaPrefix = computeApiKeySha256Prefix(trimmedValue);
    let nextExpiresAt = current.expiresAt;
    let nextExpiresAtSource = current.expiresAtSource;
    if (request.expiresAt === null) {
      nextExpiresAt = undefined;
      nextExpiresAtSource = undefined;
    } else if (request.expiresAt !== undefined) {
      if (!request.expiresAt.trim()) {
        nextExpiresAt = undefined;
        nextExpiresAtSource = undefined;
      } else {
        const normalized = normalizeApiKeyExpiresAt(request.expiresAt);
        if (!normalized) throw new Error("Enter a valid expiration date (YYYY-MM-DD or RFC3339).");
        nextExpiresAt = normalized;
        nextExpiresAtSource = request.expiresAtSource ?? "user";
      }
    } else {
      const jwtExpiry = detectJwtExpiresAt(trimmedValue);
      if (jwtExpiry) {
        nextExpiresAt = jwtExpiry;
        nextExpiresAtSource = "detected";
      } else if (current.expiresAtSource === "detected") {
        nextExpiresAt = undefined;
        nextExpiresAtSource = undefined;
      }
    }

    const slot = apiKeySecretName(current.id);
    const previousSecret = await this.options.secretStore.getSecret(slot).catch(() => undefined);
    await this.options.secretStore.setSecret(slot, trimmedValue);
    const rotated: ApiKeyRecord = {
      id: current.id,
      provider: current.provider,
      name: current.name,
      ...(current.note ? { note: current.note } : {}),
      fingerprint: deriveApiKeyFingerprint(trimmedValue),
      valueSha256Prefix: newShaPrefix,
      ...(current.organizationId ? { organizationId: current.organizationId } : {}),
      ...(current.projectId ? { projectId: current.projectId } : {}),
      ...(current.baseUrl ? { baseUrl: current.baseUrl } : {}),
      ...(nextExpiresAt ? { expiresAt: nextExpiresAt, expiresAtSource: nextExpiresAtSource ?? "user" } : {}),
      allowedFeatures: current.allowedFeatures,
      createdAt: current.createdAt,
      updatedAt: new Date(this.now()).toISOString(),
    };
    const nextKeys = existing.map((entry, idx) => (idx === index ? rotated : entry));
    try {
      await this.writeConfigPatchTargeted({ apiKeys: { keys: nextKeys } });
    } catch (error) {
      if (previousSecret !== undefined) {
        await this.options.secretStore.setSecret(slot, previousSecret).catch(() => undefined);
      } else {
        await this.options.secretStore.deleteSecret(slot).catch(() => undefined);
      }
      throw error;
    }
    // Rotation clears any previously recorded auth error for this key.
    this.apiKeyAuthErrors.delete(current.id);
    const bindings = collectApiKeyBindings(this.readCurrentConfigObject(), current.id);
    if (bindings.some((binding) => binding.feature === "codex_model_provider")) {
      this.emitCodexModelProviderKeysChanged();
    } else if (isOpenCodeStandaloneVaultRecord(current)) {
      this.emitOpenCodeVaultConfigChanged();
    }
    this.emitOutpostModelProxySecretsChanged();
    const snapshot = await this.readSettingsProjection();
    return {
      key: snapshot.apiKeys?.keys.find((entry) => entry.id === current.id),
      snapshot,
    };
  }

  /** Atomically remove a named key from `config.toml`, clear all referencing bindings, and delete its `state.db` slot. */
  async deleteApiKey(request: DeleteApiKeyRequest): Promise<ApiKeyMutationResponse> {
    return await this.runApiKeyMutation(async () => await this.deleteApiKeyLocked(request));
  }

  private async deleteApiKeyLocked(request: DeleteApiKeyRequest): Promise<ApiKeyMutationResponse> {
    const existing = this.readApiKeyRecords();
    const target = existing.find((entry) => entry.id === request.id);
    if (!target) {
      return { snapshot: await this.readSettingsProjection() };
    }
    const remaining = existing.filter((entry) => entry.id !== request.id);
    const currentConfig = this.readCurrentConfigObject();
    const { patch: clearBindingsPatch } = buildClearInvalidBindingsPatch(
      currentConfig,
      request.id,
    );
    await this.writeConfigPatchTargeted({
      ...clearBindingsPatch,
      apiKeys: { keys: remaining },
    });
    await this.options.secretStore.deleteSecret(apiKeySecretName(request.id));
    this.apiKeyAuthErrors.delete(request.id);
    if (isOpenCodeStandaloneVaultRecord(target)) {
      this.emitOpenCodeVaultConfigChanged();
    }
    this.emitOutpostModelProxySecretsChanged();
    return { snapshot: await this.readSettingsProjection() };
  }

  /** Promote an unmigrated legacy single-purpose secret into a named key and bind the feature atomically. */
  async promoteLegacyApiKey(request: PromoteLegacyApiKeyRequest): Promise<ApiKeyMutationResponse> {
    return await this.runApiKeyMutation(async () => await this.promoteLegacyApiKeyLocked(request));
  }

  private async promoteLegacyApiKeyLocked(request: PromoteLegacyApiKeyRequest): Promise<ApiKeyMutationResponse> {
    let rawValue: string | undefined;
    let legacySecretToDelete: DesktopSettingsSecretName | undefined;
    let codexTargetId: string | undefined;
    let customBaseUrl: string | undefined;

    switch (request.feature) {
      case "audio_transcription":
        rawValue = await this.options.secretStore.getSecret("openaiTranscriptionApiKey");
        legacySecretToDelete = "openaiTranscriptionApiKey";
        break;
      case "openai_decisions":
        rawValue = await this.options.secretStore.getSecret("openaiDecisionsApiKey");
        legacySecretToDelete = "openaiDecisionsApiKey";
        break;
      case "decision_jev":
        rawValue = await this.options.secretStore.getSecret("typesafeJevApiKey");
        legacySecretToDelete = "typesafeJevApiKey";
        break;
      case "decision_local":
        rawValue = await this.options.secretStore.getSecret("decisionLocalApiKey");
        legacySecretToDelete = "decisionLocalApiKey";
        customBaseUrl = this.readModelsConfig().decisionModels?.local?.endpoint ?? DECISION_LOCAL_DEFAULT_ENDPOINT;
        break;
      case "research_mathos":
        rawValue = await this.options.secretStore.getSecret("mathosPlatformApiKey");
        legacySecretToDelete = "mathosPlatformApiKey";
        break;
      case "codex_model_provider": {
        if (!request.targetId) throw new Error("Choose a Codex model provider to promote its legacy key.");
        const legacyMap = await this.readLegacyCodexModelProviderKeys();
        rawValue = legacyMap[request.targetId];
        codexTargetId = request.targetId;
        const providerConfig = this.resolveCodexModelProviders().find((p) => p.id === request.targetId);
        customBaseUrl = providerConfig?.baseUrl;
        break;
      }
      case "research_harness_model":
        throw new Error("Research bridge model uses an environment variable, not a legacy stored secret.");
      case "outpost_model_proxy":
        throw new Error("Outpost model proxies use named API keys directly, not a legacy stored secret.");
    }

    if (!rawValue?.trim()) {
      throw new Error(`No legacy key is stored for ${API_KEY_FEATURE_META[request.feature].label}.`);
    }

    const detected = detectApiKeyProvider(rawValue);
    const defaultProvider: ApiKeyProvider =
      detected && compatibleFeaturesForProvider(detected).includes(request.feature)
        ? detected
        : API_KEY_FEATURE_META[request.feature].defaultProvider;
    const existing = this.readApiKeyRecords();
    const suggestedName = request.name?.trim() || suggestApiKeyName(defaultProvider, existing);
    const allowedFeatures = request.allowedFeatures?.length
      ? filterAllowedFeaturesForProvider(defaultProvider, [...request.allowedFeatures, request.feature])
      : defaultAllowedFeaturesForProvider(defaultProvider);

    const created = await this.createApiKeyLocked({
      provider: defaultProvider,
      name: suggestedName,
      value: rawValue,
      ...(request.note ? { note: request.note } : {}),
      ...(request.expiresAt ? { expiresAt: request.expiresAt } : {}),
      ...(defaultProvider === "custom" && customBaseUrl ? { baseUrl: customBaseUrl } : {}),
      allowedFeatures,
      bindFeatures: [{
        feature: request.feature,
        ...(codexTargetId ? { targetId: codexTargetId } : {}),
        force: true,
      }],
    });

    // Clear the old legacy slot after the named key and binding are safely committed.
    if (legacySecretToDelete) {
      await this.options.secretStore.deleteSecret(legacySecretToDelete).catch(() => undefined);
    } else if (codexTargetId) {
      await this.setCodexModelProviderApiKey(codexTargetId, undefined).catch(() => undefined);
    }
    const snapshot = await this.readSettingsProjection();
    return {
      key: created.key ? snapshot.apiKeys?.keys.find((entry) => entry.id === created.key?.id) : undefined,
      snapshot,
    };
  }

  /** Opt-in zero-cost key verification (plus OpenRouter `expires_at` auto-detection). */
  async testApiKey(
    request: TestApiKeyRequest,
    fetchImpl?: typeof globalThis.fetch,
  ): Promise<TestApiKeyResponse> {
    const explicitValue = request.value?.trim();
    let rawValue = explicitValue;
    let provider = request.provider;
    let organizationId = request.organizationId;
    let projectId = request.projectId;
    let baseUrl = request.baseUrl;
    let savedRecord: ApiKeyRecord | undefined;

    if (request.id) {
      savedRecord = this.readApiKeyRecords().find((entry) => entry.id === request.id);
      if (!savedRecord) {
        return { ok: false, summary: "API key not found." };
      }
      provider = savedRecord.provider;
      if (!explicitValue) {
        // When decrypting a stored secret, ignore caller-supplied URL/account overrides so the secret
        // can never be sent to an arbitrary host or project/org header.
        organizationId = savedRecord.organizationId;
        projectId = savedRecord.projectId;
        baseUrl = savedRecord.baseUrl;
        rawValue = (await this.options.secretStore.getSecret(apiKeySecretName(savedRecord.id)))?.trim();
      } else {
        organizationId ??= savedRecord.organizationId;
        projectId ??= savedRecord.projectId;
        baseUrl ??= savedRecord.baseUrl;
      }
    }
    if (!rawValue) {
      return { ok: false, summary: "Enter an API key to test." };
    }
    const result = await verifyApiKey({
      provider,
      apiKey: rawValue,
      organizationId,
      projectId,
      baseUrl,
      mathosOrigin: this.configStore.read("research").mathos?.origin,
      fetch: fetchImpl,
    });
    if (savedRecord) {
      if (result.ok) {
        this.clearApiKeyAuthError(savedRecord.id);
        if (
          result.detectedExpiresAt
          && (!savedRecord.expiresAt || savedRecord.expiresAtSource === "detected")
          && savedRecord.expiresAt !== result.detectedExpiresAt
        ) {
          await this.updateApiKey({
            id: savedRecord.id,
            expiresAt: result.detectedExpiresAt,
            expiresAtSource: result.detectedExpiresAtSource ?? "detected",
          }).catch(() => undefined);
        }
      } else if (result.statusCode === 401 || result.statusCode === 403) {
        this.recordApiKeyAuthError(savedRecord.id, {
          message: result.summary,
          statusCode: result.statusCode,
        });
      }
    }
    const { statusCode: _statusCode, ...response } = result;
    return response;
  }

  private readCurrentConfigObject(): DesktopSettingsConfig {
    return {
      apiKeys: this.configStore.read("apiKeys"),
      federation: this.configStore.read("federation"),
      models: this.configStore.read("models"),
      research: this.configStore.read("research"),
    };
  }

  private async readAndPublishSecretState(
    secret: DesktopSettingsSecretName,
  ): Promise<DesktopSettingsSecretState> {
    return await this.readSecretState(
      secret,
      secretEnvironmentKey(secret),
      this.options.secretStore.describe().available,
    );
  }

  private resolveSecretSync(
    secret: DesktopSettingsSecretName,
    envKey: string | undefined,
  ): string | undefined {
    return (
      (envKey ? readEnvString(this.env, envKey) : undefined)
      ?? this.options.secretStore.getSecretSync?.(secret)
    );
  }
}

function secretEnvironmentKey(
  secret: DesktopSettingsSecretName,
): string | undefined {
  if (isApiKeySecretName(secret)) return undefined;
  switch (secret) {
    case "telegramBotToken":
      return TELEGRAM_BOT_TOKEN_ENV;
    case "discordBotToken":
      return DISCORD_BOT_TOKEN_ENV;
    case "mattermostBotToken":
      return MATTERMOST_BOT_TOKEN_ENV;
    case "mattermostHmacSecret":
      return MATTERMOST_CALLBACK_HMAC_SECRET_ENV;
    case "slackBotToken":
      return SLACK_BOT_TOKEN_ENV;
    case "slackAppToken":
      return SLACK_APP_TOKEN_ENV;
    case "slackSigningSecret":
      return SLACK_SIGNING_SECRET_ENV;
    case "feishuAppId":
      return FEISHU_APP_ID_ENV;
    case "feishuAppSecret":
      return FEISHU_APP_SECRET_ENV;
    case "feishuEncryptKey":
      return FEISHU_ENCRYPT_KEY_ENV;
    case "feishuVerificationToken":
      return FEISHU_VERIFICATION_TOKEN_ENV;
    case "lineChannelAccessToken":
      return LINE_CHANNEL_ACCESS_TOKEN_ENV;
    case "lineChannelSecret":
      return LINE_CHANNEL_SECRET_ENV;
    case "federationInstancePrivateKey":
    case "federationNoiseStaticPrivateKey":
    case "federationCloudflareClientCertificate":
    case "federationCloudflareClientPrivateKey":
    case "federationCloudflareAccessClientId":
    case "federationCloudflareAccessClientSecret":
    case "pwrsnapMcpCredential":
    case "pwrgitMcpCredential":
    case "mcpStdioConnectionSecrets":
    case "mcpRemoteConnectionSecrets":
    case "decisionLocalApiKey":
    case "typesafeJevApiKey":
    case "openaiTranscriptionApiKey":
    case "codexModelProviderKeys":
    case "outpostModelProxyPlaceholders":
    case "mathosPlatformApiKey":
    case "networkHttpProxyPassword":
    case "networkHttpsProxyPassword":
    case "networkAllProxyPassword":
      return undefined;
    case "openaiDecisionsApiKey":
      return OPENAI_DECISIONS_API_KEY_ENV;
  }
}

function parseCodexModelProviderKeys(value: string | undefined): Record<string, string> {
  return parseStringSecretMap(value);
}

function parseStringSecretMap(value: string | undefined): Record<string, string> {
  if (!value) return {};
  const parsed = JSON.parse(value) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] =>
    typeof entry[1] === "string" && entry[1].length > 0));
}

function feishuTenantUrlForRegion(region: "feishu" | "lark"): string {
  return region === "lark" ? LARK_DEFAULT_TENANT_URL : FEISHU_DEFAULT_TENANT_URL;
}

