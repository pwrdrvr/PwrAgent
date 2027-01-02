import { isForgeKind } from "@pwragent/shared/forge-product";
import { discoverGithubEnterpriseAccounts } from "../../pr-status/github-enterprise-auth";
import { getForgeHostRegistry } from "../../pr-status/forge-host-registry";
import { clearGitHubRemoteCache } from "../../pr-status/git-remote";
import { addAbortListener } from "node:events";
import { codexAuthState } from "../../codex-auth-state";
import { claudeEnvironment, inspectClaudeInstallation, isClaudeInstallationAvailable } from "../../claude/claude-executable";
import { resolveMainEntryPath } from "../../runtime-resources";
import { openClaudeSessionReader } from "../../claude/claude-session-reader";
import { getOwnerHostServices } from "../../owner-host";
import { registerReceivingFolderIpc } from "./receiving-folder";
import { registerWorktreeFolderIpc } from "./worktree-folder";
import { CodexAppServerClient } from "../../codex-app-server/desktop-client";
import { validateGlabCommand } from "../../settings/glab-discovery";
import { validateCodexModelProviders } from "@pwragent/shared/codex-model-providers";
import { CodexModelProviderCatalog } from "../../app-server/codex-model-provider-catalog";
import { verifyPortableProvider } from "../../codex-app-server/portable-provider-probe";
import {
  codexConfigHomesFromProfiles,
  scanCodexModelProviderImports,
} from "../../settings/codex-model-provider-import";
import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { openExternal } from "../open-external";
import { IterableMapper } from "@shutterstock/p-map-iterable";
import type {
  AcpAgentPreference,
  AcpAgentSettingsEntry,
  AcknowledgeAcpAgentUpdateRequest,
  AcknowledgeAcpAgentUpdateResponse,
  ListAcpAgentSettingsRequest,
  ListAcpAgentSettingsResponse,
  CancelProviderCatalogRefreshRequest,
  ReadProviderCatalogRefreshResponse,
  ProviderCatalogRefreshState,
} from "@pwragent/shared/contracts/backend";
import type {
  CheckDesktopCodexAuthProfileStatusRequest,
  CheckDesktopCodexAuthProfileStatusResponse,
  DiscoverRecentProjectsRequest,
  DiscoverRecentProjectsResponse,
  ClearDesktopSettingsSecretRequest,
  CompleteOnboardingCodexBootstrapRequest,
  CompleteOnboardingCodexBootstrapResponse,
  CreateDesktopCodexAuthProfileRequest,
  CreateDesktopCodexAuthProfileResponse,
  DesktopMessagingContactLookupRequest,
  DesktopMessagingContactLookupResponse,
  DesktopMessagingSettingsProjection,
  DesktopSettingsConfigPatch,
  DesktopSettingsSecretName,
  DesktopSettingsSecretWriteResponse,
  DesktopSettingsWriteResponse,
  DesktopSettingsSnapshot,
  InspectDiscordThreadPermissionsRequest,
  InspectDiscordThreadPermissionsResponse,
  ListDiscordThreadPermissionChannelsRequest,
  ListDiscordThreadPermissionChannelsResponse,
  ReadDesktopSettingsRequest,
  ReadDesktopSettingsResponse,
  ReadDesktopConfigBootstrapResponse,
  ReadDesktopFullAccessPolicyResponse,
  ReadDesktopMessagingSettingsResponse,
  InspectCodeSignaturesRequest,
  InspectCodeSignaturesResponse,
  PickGhCommandResponse,
  PickGitCommandResponse,
  ManagedGitActionRequest,
  ManagedGitActionResponse,
  RefreshDesktopCodexDiscoveryRequest,
  ApiKeyMutationResponse,
  CreateApiKeyRequest,
  DeleteApiKeyRequest,
  PromoteLegacyApiKeyRequest,
  RotateApiKeyRequest,
  TestApiKeyRequest,
  TestApiKeyResponse,
  UpdateApiKeyRequest,
  SetCodexModelProviderApiKeyRequest,
  SetCodexModelProviderApiKeyResponse,
  TestCodexModelProviderRequest,
  ReplaceDesktopSettingsSecretRequest,
  SettingsCredentialTestKind,
  SettingsCredentialTestRequest,
  SettingsCredentialTestResult,
  OpenDiscordThreadPermissionRequest,
  OpenDiscordThreadPermissionResponse,
  OpenSlackAppMessagesResponse,
  OpenSlackAppSettingsResponse,
  SlackCreateAppRequest,
  SlackCreateAppResponse,
  StartDesktopCodexAuthProfileLoginRequest,
  StartDesktopCodexAuthProfileLoginResponse,
  WriteDesktopSettingsConfigRequest,
} from "@pwragent/shared/contracts/settings";
import type {
  CodexModelProviderTestResult,
  CodexModelProviderImportScan,
} from "@pwragent/shared/codex-model-providers";
import {
  DESKTOP_MARKDOWN_RENDERING_DEFAULTS,
  isMessagingRuntimeSecret,
  isValidatedDiscoveryCandidate,
  resolveDesktopLogsViewerPreferences,
} from "@pwragent/shared/contracts/settings";
import { isAcpBackendId } from "@pwragent/shared/contracts/navigation";
import {
  sanitizeMessagingContactHandle,
  sanitizeMessagingContactLabel,
} from "@pwragent/shared/messaging-contact-labels";
import {
  ONBOARDING_COMPLETE_CODEX_BOOTSTRAP_CHANNEL,
  ACP_AGENTS_LIST_CHANNEL,
  ACP_AGENT_UPDATE_ACKNOWLEDGE_CHANNEL,
  PROVIDER_CATALOG_REFRESH_CANCEL_CHANNEL,
  PROVIDER_CATALOG_REFRESH_EVENT_CHANNEL,
  PROVIDER_CATALOG_REFRESH_READ_CHANNEL,
  PROVIDER_CATALOG_REFRESH_START_CHANNEL,
  SETTINGS_CHECK_CODEX_AUTH_PROFILE_STATUS_CHANNEL,
  SETTINGS_CLEAR_SECRET_CHANNEL,
  SETTINGS_API_KEY_CREATE_CHANNEL,
  SETTINGS_API_KEY_UPDATE_CHANNEL,
  SETTINGS_API_KEY_ROTATE_CHANNEL,
  SETTINGS_API_KEY_DELETE_CHANNEL,
  SETTINGS_API_KEY_PROMOTE_LEGACY_CHANNEL,
  SETTINGS_API_KEY_TEST_CHANNEL,
  SETTINGS_DISCOVER_RECENT_PROJECTS_CHANNEL,
  SETTINGS_SET_CODEX_MODEL_PROVIDER_KEY_CHANNEL,
  SETTINGS_TEST_CODEX_MODEL_PROVIDER_CHANNEL,
  SETTINGS_REFRESH_CODEX_MODEL_PROVIDER_CATALOGS_CHANNEL,
  SETTINGS_SCAN_CODEX_MODEL_PROVIDER_IMPORTS_CHANNEL,
  SETTINGS_CREATE_CODEX_AUTH_PROFILE_CHANNEL,
  SETTINGS_LAST_CREDENTIAL_TEST_CHANNEL,
  SETTINGS_INSPECT_DISCORD_THREAD_PERMISSIONS_CHANNEL,
  SETTINGS_LIST_DISCORD_THREAD_PERMISSION_CHANNELS_CHANNEL,
  SETTINGS_OPEN_DISCORD_THREAD_PERMISSION_CHANNEL,
  SETTINGS_OPEN_SLACK_APP_MESSAGES_CHANNEL,
  SETTINGS_OPEN_SLACK_APP_SETTINGS_CHANNEL,
  SETTINGS_OPEN_SLACK_CREATE_APP_CHANNEL,
  SETTINGS_INSPECT_CODE_SIGNATURES_CHANNEL,
  SETTINGS_PICK_GH_COMMAND_CHANNEL,
  SETTINGS_PICK_GLAB_COMMAND_CHANNEL,
  SETTINGS_PICK_GIT_COMMAND_CHANNEL,
  SETTINGS_REFRESH_GIT_DISCOVERY_CHANNEL,
  SETTINGS_DISCOVER_GITHUB_ENTERPRISE_CHANNEL,
  SETTINGS_DISCOVER_FORGE_HOSTS_CHANNEL,
  SETTINGS_READ_CHANNEL,
  SETTINGS_MANAGED_EMBEDDINGS_CHANNEL,
  SETTINGS_READ_MANAGED_CODEX_TRACK_TAGS_CHANNEL,
  MANAGED_RUNTIME_PROGRESS_READ_CHANNEL,
  TOKEN_MISER_READ_USAGE_CHANNEL,
  SETTINGS_READ_BOOTSTRAP_CHANNEL,
  SETTINGS_READ_FULL_ACCESS_POLICY_CHANNEL,
  SETTINGS_RECEIVING_FOLDER_CHANNEL,
  SETTINGS_WORKTREE_FOLDER_CHECK_CHANNEL,
  SETTINGS_READ_MESSAGING_CHANNEL,
  SETTINGS_REFRESH_CODEX_DISCOVERY_CHANNEL,
  SETTINGS_REPLACE_SECRET_CHANNEL,
  SETTINGS_RESOLVE_MESSAGING_CONTACT_CHANNEL,
  SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL,
  SETTINGS_CANCEL_CODEX_AUTH_PROFILE_LOGIN_CHANNEL,
  SETTINGS_TEST_CREDENTIALS_CHANNEL,
  SETTINGS_LINE_RICH_MENU_CHANNEL,
  SETTINGS_LIST_DECISION_MODELS_CHANNEL,
  SETTINGS_WRITE_CONFIG_CHANNEL,
  SETTINGS_MANAGED_GIT_ACTION_CHANNEL,
} from "../../../shared/ipc";
import type { ManagedRuntimeProgress } from "../../../shared/managed-runtime-progress";
import { readManagedRuntimeProgress } from "../../managed-runtime-progress";
import type { DesktopSettingsService } from "../../settings/desktop-settings-service";
import type { ResolvedProviderEnvOverlay } from "../../settings/provider-env-overlay-resolver";
import { checkDecisionProvider, listDecisionModels } from "../../decision/decision-provider-check";
import type { DecisionModelListing, DecisionProviderId } from "@pwragent/shared/decision-models";
import {
  getDesktopConfigStore,
  getDesktopSettingsService,
} from "../../settings/desktop-settings-singleton";
import {
  acpProviderCommandOverrideFromSnapshot,
  acpProviderEnabledFromSnapshot,
  providerProjectionForRegistryId,
} from "../../settings/config-store/provider-runtime-config";
import {
  getDesktopBackendRegistry,
} from "../../app-server/backend-registry";
import {
  assertProviderDiscoveryPermit,
  issueProviderDiscoveryPermit,
  type ProviderDiscoveryPermit,
} from "../../settings/provider-discovery-permit";
import {
  ProviderCatalogRefreshCoordinator,
  type ProviderCatalogRefreshProgress,
  type ProviderCatalogRefreshProviderUpdate,
} from "../../settings/provider-catalog-refresh";
import { subscribersForChannel } from "../window-channels";
import { CredentialTester } from "../../credential-tester/credential-tester";
import { getDesktopMessagingRuntime } from "../../messaging/messaging-runtime";
import { loadDesktopMessagingConfigFromSettings } from "../../messaging/messaging-config";
import { resolveRuntimeMessagingOverride } from "../../runtime-flags";
import { getRuntimeMessagingLeaseCoordinator } from "../../runtime-messaging-lease";
import { validateGhCommand } from "../../settings/gh-discovery";
import { validateGitCommand } from "../../settings/git-discovery";
import { CodeSignatureInspector } from "../../settings/code-signature";
import {
  CodexLoginManager,
  collectCodexStatus,
  createCodexAuthProfile,
  readCodexAuthInfo,
  resolveCodexHomeForProfile,
  resolveDefaultCodexHome,
} from "@pwrdrvr/codex-discovery";
import { isSafeExternalOpenUrl, isSlackAppDeepLink } from "../../external-url-policy";
import { getMainLogger } from "../../log";
import { timeStartupProfileOperation } from "../../diagnostics/startup-profile-events";
import type { AcpAgentStrategy } from "@pwrdrvr/agent-acp/strategies";
import { AcpAgentService } from "../../acp/acp-agent-service";
import { isBannedAcpRegistryId } from "../../acp/acp-agent-allowlist";
import { discoverLocalAcpAgentRecords } from "../../acp/acp-instance-discovery";
import { resolveE2eAcpDiscoveryOptions } from "../../acp/acp-e2e-discovery";
import { ACP_LOCAL_AGENT_STRATEGIES, ANTIGRAVITY_ACP_STRATEGY } from "../../acp/acp-local-strategies";
import { registerAntigravitySetupIpc } from "./antigravity-setup";
import { getAntigravityBillingDetector } from "../../acp/antigravity-billing-singleton";
import { registerGrokSetupIpc } from "./grok-setup";
import { registerOpenCodeSetupIpc } from "./opencode-setup";
import type { OpenCodeRuntimeConfig } from "../../acp/opencode-provider-config";
import { isFederationWindowWebContents } from "../federation-window-registry";
import {
  grokUpdateChecksDisabled,
  isPwrAgentOwnedGrokRuntime,
  preserveGrokUpdateAcknowledgement,
} from "../../acp/grok-cli-update";
import { externalGrokTarget } from "../../acp/grok-cli-user-update";
import {
  ensureAcpRuntimeDiscoveryWorkspace,
  probeAcpRuntimeCapabilities,
} from "../../acp/acp-capability-probe";
import {
  hasObsoleteGrokMissingPermissionModeError,
  hasSupportedCachedGrokCapabilities,
  installedAcpRecordActionRequiredMessage,
  retainedAcpDiscoveryErrorAfterMerge,
  retainedManagedAntigravityCatalog,
  shouldReprobeAcpCapabilities,
} from "../../acp/acp-capability-freshness";
import { acpDiscoveryActionRequiredMessage } from "../../acp/acp-discovery-error";
import { acpAgentLaunchIdentity } from "../../acp/acp-launch-descriptor";
import { describeDistributionSource } from "../../acp/acp-install-provenance";
import { selectAcpDistributionForCurrentPlatform } from "../../acp/acp-platform-distribution";
import { AcpRegistryService } from "../../acp/acp-registry-service";
import type {
  AcpInstalledAgentRecord,
  AcpRegistryAgent,
  AcpRegistryAgentWithPolicy,
  AcpRegistryDistribution,
  AcpRegistrySnapshot,
} from "../../acp/acp-registry-types";
import { resolveWindowsCodexLaunchCommand } from "../../codex-windows-launch";
import { normalizeProfileName, resolveActiveProfilePath, resolveBootstrapProfilePath } from "../../profile";
import {
  discoverRecentProjects,
  readRecentCodexDirectories,
  RecentProjectDiscoveryRuns,
} from "../../onboarding/recent-project-discovery";
import { resolveDirectoryRegistrationRoot } from "../../app-server/directory-registration-service";
import { isBootstrapProfile } from "../../profile-service";

const settingsIpcLog = getMainLogger("pwragent:settings");
const ACP_UPDATE_SNOOZE_MS = 24 * 60 * 60_000;
// Codex profile login runs through @pwrdrvr/codex-discovery's
// CodexLoginManager. Track one active generation/manager per profile so:
// - cancelling one profile stops only that profile (even while resolving the
//   Codex command before spawn),
// - a stale pre-cancel start cannot spawn or clobber a newer retry, and
// - finished or failed logins do not retain managers across profiles.
type ActiveCodexLogin = {
  generation: number;
  manager?: CodexLoginManager;
};
const activeCodexLogins = new Map<string, ActiveCodexLogin>();
let nextCodexLoginGeneration = 0;

function beginCodexProfileLogin(profile: string): number {
  const previous = activeCodexLogins.get(profile);
  previous?.manager?.dispose();
  const generation = ++nextCodexLoginGeneration;
  activeCodexLogins.set(profile, { generation });
  return generation;
}

function isCurrentCodexLogin(profile: string, generation: number): boolean {
  return activeCodexLogins.get(profile)?.generation === generation;
}

function attachCodexLoginManager(profile: string, generation: number): CodexLoginManager | undefined {
  const entry = activeCodexLogins.get(profile);
  if (!entry || entry.generation !== generation) return undefined;
  const manager = new CodexLoginManager({
    openExternal: (url: string) => openExternal(url),
    logger: getMainLogger("pwragent:codex-login"),
  });
  entry.manager = manager;
  return manager;
}

function finishCodexProfileLogin(profile: string, generation: number): void {
  const entry = activeCodexLogins.get(profile);
  if (!entry || entry.generation !== generation) return;
  activeCodexLogins.delete(profile);
  entry.manager?.dispose();
}

function cancelCodexProfileLogin(profile: string): { cancelled: boolean } {
  const entry = activeCodexLogins.get(profile);
  if (!entry) return { cancelled: false };
  activeCodexLogins.delete(profile);
  entry.manager?.dispose();
  return { cancelled: true };
}

function disposeAllCodexLoginManagers(): void {
  for (const entry of activeCodexLogins.values()) {
    entry.manager?.dispose();
  }
  activeCodexLogins.clear();
}

function getService(service?: DesktopSettingsService): DesktopSettingsService {
  return service ?? getDesktopSettingsService();
}

function invalidateAcpRefreshCacheAfterWrite(
  patch: WriteDesktopSettingsConfigRequest["patch"],
): void {
  if (patch.acpAgents !== undefined) {
    recentAcpRefreshes.clear();
  }
  if (patch.acpAgents?.antigravity !== undefined) {
    antigravityDiscoveryRevision += 1;
    if (patch.acpAgents.antigravity.cliPath !== undefined) {
      getAntigravityBillingDetector().invalidate();
    }
  }
  if (patch.acpAgents?.grok !== undefined) {
    grokDiscoveryRevision += 1;
  }
  if (patch.acpAgents?.opencode !== undefined) {
    opencodeDiscoveryRevision += 1;
  }
  // A config write only invalidates normalized provider state. It is never
  // authority to launch discovery or rebuild a provider harness; the Settings
  // or setup action that initiated the write requests a permitted probe
  // explicitly when it needs verification.
}

// Coalesces concurrent ACP refreshes. A refresh runs cheap local discovery and
// may launch agents to probe capabilities; users can double-click an explicit
// refresh or trigger overlapping setup and Settings actions, so without this
// two passes would launch the same agents in parallel. Pure cache reads
// (refresh === false) never launch and are not coalesced.
//
// We track provider scope so narrower requests can ride an in-flight superset.
// Force bypasses old durable capability freshness; it never justifies launching
// a second copy of an agent that main is already probing. When a broader
// request arrives second, it waits for overlapping providers and refreshes only
// the remainder. A matching late arrival also reuses a result for five seconds.
type InFlightAcpRefresh = {
  probeCapabilities: boolean;
  registryIds: ReadonlySet<string>;
  promise: Promise<ListAcpAgentSettingsResponse>;
  antigravityRevision: number;
  grokRevision: number;
  opencodeRevision: number;
  /** The agents' Settings environment rows when the pass started; see `acpEnvironmentKey`. */
  environmentKey: string;
};

/**
 * Every agent's environment row revision (no values). A refresh that started
 * under other rows probed other endpoints, so it is neither joined nor reused.
 */
function acpEnvironmentKey(service: DesktopSettingsService | undefined): string {
  if (!service) return "";
  return JSON.stringify(LOCAL_ACP_REGISTRY_IDS.map((registryId) => service.providerEnvOverlayRevision(`acp:${registryId}`) ?? null));
}

// One per key of the settings contract's `acpAgents`, which Settings and
// guided setup also key by: an agent added there, or only here, fails
// typecheck until both sides list it.
const LOCAL_ACP_AGENTS: Record<keyof DesktopSettingsSnapshot["acpAgents"], true> = {
  gemini: true,
  grok: true,
  kimi: true,
  opencode: true,
  qwen: true,
  antigravity: true,
};
const LOCAL_ACP_REGISTRY_IDS = Object.keys(LOCAL_ACP_AGENTS) as Array<
  keyof DesktopSettingsSnapshot["acpAgents"]
>;
const inFlightAcpRefreshes = new Set<InFlightAcpRefresh>();
let antigravityDiscoveryRevision = 0;
let grokDiscoveryRevision = 0;
let opencodeDiscoveryRevision = 0;
let disposeAntigravitySetup: (() => void) | undefined;
let disposeGrokSetup: (() => void) | undefined;
let disposeOpenCodeSetup: (() => void) | undefined;
const recentAcpRefreshes = new Set<
  InFlightAcpRefresh & {
    completedAt: number;
    response: ListAcpAgentSettingsResponse;
  }
>();
const ACP_REFRESH_REUSE_TTL_MS = 5_000;
const USER_INITIATED_ACP_PROBE_TIMEOUT_MS = 10 * 60_000;
// The registry only decorates entries and a stored snapshot stands in when it
// is unreachable, so an unresponsive endpoint must not hold up discovery.
const ACP_REGISTRY_FETCH_TIMEOUT_MS = 15_000;
const JOINED_ACP_REFRESH_PHASE = "Waiting for a provider refresh already running";
// Each capability probe launches a whole agent CLI, so a refresh starts a few
// at a time rather than every installed runtime at once.
const ACP_PROBE_CONCURRENCY = 4;

function acpRefreshRegistryIds(
  request: ListAcpAgentSettingsRequest,
): ReadonlySet<string> {
  const requested = request.registryIds
    ? new Set(request.registryIds)
    : undefined;
  return new Set(
    LOCAL_ACP_REGISTRY_IDS.filter(
      (registryId) => !requested || requested.has(registryId),
    ),
  );
}

function setContainsAll(
  candidate: ReadonlySet<string>,
  requested: ReadonlySet<string>,
): boolean {
  return [...requested].every((registryId) => candidate.has(registryId));
}

function setsOverlap(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): boolean {
  return [...left].some((registryId) => right.has(registryId));
}

function invalidateRecentAcpRefreshes(
  registryIds: ReadonlySet<string>,
): void {
  for (const recent of recentAcpRefreshes) {
    if (setsOverlap(recent.registryIds, registryIds)) {
      recentAcpRefreshes.delete(recent);
    }
  }
}

async function refreshAntigravitySetup(
  settingsService: DesktopSettingsService,
  probeCapabilities: boolean,
  installedCommand?: string,
) {
  antigravityDiscoveryRevision += 1;
  const registryIds = ["antigravity"];
  invalidateRecentAcpRefreshes(new Set(registryIds));
  const registry = getDesktopBackendRegistry();
  registry.invalidateProviderRuntimeSelections({ acp: true, acpRegistryIds: registryIds, codex: false });
  const store = new AcpAgentService();
  const previouslyInstalled = installedCommand
    && store.getInstalledAgent("acp:antigravity")?.installStatus === "installed";
  const env = await settingsService.resolveTerminalSpawnEnvAsync().catch(() => undefined);
  const records = await listInstalledAndLocalAcpAgents(store, {
    permit: issueProviderDiscoveryPermit("settings-user-action"),
    readProviders: () => settingsService.readProvidersConfig(),
    resolveProviderEnvOverlay: (backend) => settingsService.resolveCheckProviderEnvOverlay(backend),
    readProviderEnvRevision: (backend) => settingsService.providerEnvOverlayRevision(backend),
    refreshLocal: true,
    registryIds,
    probeCapabilities,
    force: probeCapabilities,
    env,
  });
  registry.invalidateProviderRuntimeSelections({ acp: true, acpRegistryIds: registryIds, codex: false });
  if (installedCommand && previouslyInstalled) {
    void registry.refreshManagedAntigravityCatalog(installedCommand).catch((error: unknown) => {
      settingsIpcLog.warn("antigravity_catalog_refresh_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
  return records.find((record) => record.registryId === "antigravity" && record.installStatus === "installed")?.launchDescriptor;
}

async function refreshGrokSetup(
  settingsService: DesktopSettingsService,
  probeCapabilities: boolean,
): Promise<void> {
  grokDiscoveryRevision += 1;
  const registryIds = ["grok"];
  invalidateRecentAcpRefreshes(new Set(registryIds));
  const registry = getDesktopBackendRegistry();
  registry.invalidateProviderRuntimeSelections({ acp: true, acpRegistryIds: registryIds, codex: false });
  const store = new AcpAgentService();
  const env = await settingsService.resolveTerminalSpawnEnvAsync().catch(() => undefined);
  await listInstalledAndLocalAcpAgents(store, {
    permit: issueProviderDiscoveryPermit("settings-user-action"),
    readProviders: () => settingsService.readProvidersConfig(),
    resolveProviderEnvOverlay: (backend) => settingsService.resolveCheckProviderEnvOverlay(backend),
    readProviderEnvRevision: (backend) => settingsService.providerEnvOverlayRevision(backend),
    refreshLocal: true,
    registryIds,
    probeCapabilities,
    force: probeCapabilities,
    env,
  });
  registry.invalidateProviderRuntimeSelections({ acp: true, acpRegistryIds: registryIds, codex: false });
}

async function refreshOpenCodeSetup(
  settingsService: DesktopSettingsService,
  probeCapabilities: boolean,
): Promise<void> {
  opencodeDiscoveryRevision += 1;
  const registryIds = ["opencode"];
  invalidateRecentAcpRefreshes(new Set(registryIds));
  const registry = getDesktopBackendRegistry();
  registry.invalidateProviderRuntimeSelections({ acp: true, acpRegistryIds: registryIds, codex: false });
  const store = new AcpAgentService();
  const env = await settingsService.resolveTerminalSpawnEnvAsync().catch(() => undefined);
  await listInstalledAndLocalAcpAgents(store, {
    permit: issueProviderDiscoveryPermit("settings-user-action"),
    readProviders: () => settingsService.readProvidersConfig(),
    resolveProviderEnvOverlay: (backend) => settingsService.resolveCheckProviderEnvOverlay(backend),
    readProviderEnvRevision: (backend) => settingsService.providerEnvOverlayRevision(backend),
    resolveOpenCodeRuntimeConfig: () => settingsService.resolveOpenCodeRuntimeConfig(),
    refreshLocal: true,
    registryIds,
    probeCapabilities,
    force: probeCapabilities,
    env,
  });
  registry.invalidateProviderRuntimeSelections({ acp: true, acpRegistryIds: registryIds, codex: false });
}

function permitAcpDiscoveryRequest(
  request: ListAcpAgentSettingsRequest,
): ProviderDiscoveryPermit | undefined {
  if (request.refresh !== true) {
    return undefined;
  }
  if (!request.discoveryIntent) {
    throw new Error(
      "ACP discovery requires a Settings or setup user-action intent.",
    );
  }
  return issueProviderDiscoveryPermit(request.discoveryIntent);
}

/**
 * `progress` reports on, and can cancel, only a pass this request starts. A
 * request that joins another pass waits for that pass's result.
 */
async function listAcpAgentSettings(
  request: ListAcpAgentSettingsRequest = {},
  service?: DesktopSettingsService,
  progress?: ProviderCatalogRefreshProgress,
): Promise<ListAcpAgentSettingsResponse> {
  const permit = permitAcpDiscoveryRequest(request);
  if (request.refresh === false) {
    return await listAcpAgentSettingsImpl(request, service, permit);
  }
  const probeCapabilities = request.probeCapabilities !== false;
  const registryIds = acpRefreshRegistryIds(request);
  const antigravityRevision = antigravityDiscoveryRevision;
  const grokRevision = grokDiscoveryRevision;
  const opencodeRevision = opencodeDiscoveryRevision;
  const environmentKey = acpEnvironmentKey(getService(service));
  const compatible = [...inFlightAcpRefreshes].filter(
    (active) => active.probeCapabilities === probeCapabilities
      && active.environmentKey === environmentKey
      && (!active.registryIds.has("antigravity") || active.antigravityRevision === antigravityRevision)
      && (!active.registryIds.has("grok") || active.grokRevision === grokRevision)
      && (!active.registryIds.has("opencode") || active.opencodeRevision === opencodeRevision),
  );
  const superset = compatible.find((active) =>
    setContainsAll(active.registryIds, registryIds),
  );
  if (superset) {
    progress?.onPhase(JOINED_ACP_REFRESH_PHASE);
    return await superset.promise;
  }

  const overlapping = compatible.filter((active) =>
    setsOverlap(active.registryIds, registryIds),
  );
  if (overlapping.length === 0) {
    const now = Date.now();
    for (const recent of recentAcpRefreshes) {
      if (now - recent.completedAt >= ACP_REFRESH_REUSE_TTL_MS) {
        recentAcpRefreshes.delete(recent);
      }
    }
    const recentMatch = [...recentAcpRefreshes].find(
      (recent) =>
        recent.probeCapabilities === probeCapabilities
        && recent.environmentKey === environmentKey
        && setContainsAll(recent.registryIds, registryIds)
        && setContainsAll(registryIds, recent.registryIds),
    );
    if (recentMatch) {
      return recentMatch.response;
    }
  }
  const coveredRegistryIds = new Set(
    overlapping.flatMap((active) => [...active.registryIds]),
  );
  const remainingRegistryIds = [...registryIds].filter(
    (registryId) => !coveredRegistryIds.has(registryId),
  );
  const run = (async () => {
    if (overlapping.length > 0) {
      progress?.onPhase(JOINED_ACP_REFRESH_PHASE);
      await Promise.all(overlapping.map((entry) => entry.promise));
    }
    if (registryIds.size > 0 && remainingRegistryIds.length === 0) {
      return await listAcpAgentSettingsImpl(
        { ...request, refresh: false },
        service,
        permit,
      );
    }
    const nextRequest =
      request.registryIds || remainingRegistryIds.length !== registryIds.size
        ? { ...request, registryIds: remainingRegistryIds }
        : request;
    invalidateRecentAcpRefreshes(acpRefreshRegistryIds(nextRequest));
    return await listAcpAgentSettingsImpl(
      nextRequest,
      service,
      permit,
      progress,
    );
  })();
  const active: InFlightAcpRefresh = {
    probeCapabilities,
    registryIds,
    promise: run,
    antigravityRevision,
    grokRevision,
    opencodeRevision,
    environmentKey,
  };
  inFlightAcpRefreshes.add(active);
  // A cancelled pass skips the probes it has not finished. Nothing may join
  // it after that, or a new request would get the cancelled pass's answer.
  const detach = (): void => {
    inFlightAcpRefreshes.delete(active);
  };
  progress?.signal.addEventListener("abort", detach, { once: true });
  try {
    const response = await run;
    if (!progress?.signal.aborted
      && (!registryIds.has("antigravity") || antigravityRevision === antigravityDiscoveryRevision)
      && (!registryIds.has("grok") || grokRevision === grokDiscoveryRevision)
      && (!registryIds.has("opencode") || opencodeRevision === opencodeDiscoveryRevision)) {
      recentAcpRefreshes.add({
        ...active,
        completedAt: Date.now(),
        response,
      });
    }
    return response;
  } finally {
    progress?.signal.removeEventListener("abort", detach);
    inFlightAcpRefreshes.delete(active);
  }
}

async function listAcpAgentSettingsImpl(
  request: ListAcpAgentSettingsRequest = {},
  service?: DesktopSettingsService,
  permit?: ProviderDiscoveryPermit,
  progress?: ProviderCatalogRefreshProgress,
): Promise<ListAcpAgentSettingsResponse> {
  const store = new AcpAgentService();
  const settingsService = getService(service);
  const registryService = new AcpRegistryService();
  let snapshot: AcpRegistrySnapshot | undefined;
  let error: string | undefined;

  if (request.refresh !== false) {
    progress?.onPhase("Reading the ACP registry");
    const timeout = AbortSignal.timeout(ACP_REGISTRY_FETCH_TIMEOUT_MS);
    try {
      snapshot = await registryService.fetchRegistry({
        signal: progress ? AbortSignal.any([progress.signal, timeout]) : timeout,
      });
      store.saveRegistrySnapshot(snapshot);
    } catch (fetchError) {
      error = timeout.aborted
        ? `The ACP registry did not respond within ${ACP_REGISTRY_FETCH_TIMEOUT_MS / 1000} seconds.`
        : fetchError instanceof Error
          ? fetchError.message
          : String(fetchError);
    }
  }

  snapshot ??= store.readRegistrySnapshot();
  let discoveryEnv: NodeJS.ProcessEnv | undefined;
  if (request.refresh === true && !progress?.signal.aborted) {
    assertProviderDiscoveryPermit(permit, [
      "settings-user-action",
      "setup-user-action",
    ]);
    progress?.onPhase("Loading your shell environment");
    try {
      // Electron and package managers can prepend transient Node bin
      // directories to the app process PATH. Discover ACP CLIs from the same
      // hydrated login-shell environment used by the integrated terminal so
      // `qwen`, `kimi`, etc. resolve to the binaries the operator invokes.
      discoveryEnv = await settingsService.resolveTerminalSpawnEnvAsync();
    } catch (envError) {
      settingsIpcLog.debug("acp_discovery_shell_env_failed", {
        error: envError instanceof Error ? envError.message : String(envError),
      });
    }
  }
  const installed = await listInstalledAndLocalAcpAgents(store, {
    ...(permit ? { permit } : {}),
    readProviders: () => settingsService.readProvidersConfig(),
    resolveProviderEnvOverlay: (backend) => settingsService.resolveCheckProviderEnvOverlay(backend),
    readProviderEnvRevision: (backend) => settingsService.providerEnvOverlayRevision(backend),
    resolveOpenCodeRuntimeConfig: () => settingsService.resolveOpenCodeRuntimeConfig(),
    refreshLocal: request.refresh === true,
    ...(request.force === true ? { force: true } : {}),
    ...(request.probeCapabilities === false
      ? { probeCapabilities: false }
      : {}),
    ...(request.registryIds ? { registryIds: request.registryIds } : {}),
    ...(discoveryEnv ? { env: discoveryEnv } : {}),
    ...(progress ? { progress } : {}),
  });
  const entries = snapshot
    ? registryService
        .applyAllowlist(snapshot)
        .filter((agent) => agent.allowlist.allowed)
        .flatMap((agent) => {
          const entry = acpAgentSettingsEntry({
            agent,
            installed: installed.find((record) => record.backendId === agent.backendId),
            registryService,
          });
          return entry ? [entry] : [];
        })
    : [];
  const listedBackendIds = new Set(entries.map((entry) => entry.backendId));
  for (const record of installed) {
    if (!listedBackendIds.has(record.backendId)) {
      entries.push(installedAcpAgentSettingsEntry(record));
    }
  }

  // Always present every supported provider as its own
  // section, even when nothing was discovered for it — they are known providers
  // we support via ACP, so an undiscovered one shows a "Not installed" status
  // instead of vanishing. Fill a placeholder for any built-in strategy that
  // neither the registry nor local discovery produced an entry for. This makes
  // the screen independent of registry availability (offline / cold start).
  const presentBackendIds = new Set(entries.map((entry) => entry.backendId));
  for (const strategy of ACP_LOCAL_AGENT_STRATEGIES) {
    if (
      isBannedAcpRegistryId(strategy.id) ||
      presentBackendIds.has(`acp:${strategy.id}`)
    ) {
      continue;
    }
    entries.push(placeholderAcpAgentSettingsEntry(strategy));
    presentBackendIds.add(`acp:${strategy.id}`);
  }

  // Local catalog order first, followed by extra entries in their existing order.
  const catalogOrder = new Map(
    ACP_LOCAL_AGENT_STRATEGIES.map((strategy, index) => [
      strategy.backendId,
      index,
    ]),
  );
  const orderedEntries = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const ao = catalogOrder.get(a.entry.backendId);
      const bo = catalogOrder.get(b.entry.backendId);
      if (ao !== undefined && bo !== undefined) {
        return ao - bo;
      }
      if (ao !== undefined) {
        return -1;
      }
      if (bo !== undefined) {
        return 1;
      }
      return a.index - b.index;
    })
    .map(({ entry }) => entry);

  const providers = settingsService.readProvidersConfig();
  for (const entry of orderedEntries) {
    entry.enabled = acpProviderEnabledFromSnapshot(providers, entry.registryId);
  }

  return {
    fetchedAt: snapshot?.fetchedAt ?? Date.now(),
    entries: orderedEntries,
    ...(error ? { error } : {}),
  };
}

/**
 * A synthetic "not installed" entry for a supported ACP provider that neither
 * local discovery nor the registry produced a record for. Sourced from the
 * built-in strategy catalog so the provider still renders its own section
 * (with a not-installed status) instead of disappearing when undiscovered or
 * when the registry is unavailable.
 */
function placeholderAcpAgentSettingsEntry(
  strategy: AcpAgentStrategy,
): AcpAgentSettingsEntry {
  return {
    backendId: `acp:${strategy.id}`,
    registryId: strategy.id,
    name: strategy.displayName,
    authors: strategy.authors,
    ...(strategy.license ? { license: strategy.license } : {}),
    ...(strategy.repositoryUrl
      ? { repositoryUrl: strategy.repositoryUrl }
      : {}),
    distributionKind: "local",
    distributionSource: `${strategy.id} (not installed)`,
    installable: false,
    installed: false,
    installStatus: "not-installed",
    authStatus: "not-required",
    verificationStatus: "unverified-allowed",
    ...(strategy.id === "antigravity"
      ? { unavailableReason: "Install Antigravity CLI 1.5 or later, enable Antigravity CLI if it is off, then click Check again in Setup." }
      : {}),
    instances: [],
  };
}

function modelCountOf(
  record: AcpInstalledAgentRecord,
): { modelCount?: number } {
  const models = record.runtimeCapabilities?.models?.availableModels;
  return models ? { modelCount: models.length } : {};
}

type AcpProbeOutcome = {
  record: AcpInstalledAgentRecord;
  update: ProviderCatalogRefreshProviderUpdate;
  /** True when this probe itself observed an action-required error. */
  actionRequired?: boolean;
};

// Never throws: IterableMapper stops handing out results at the first mapper
// error, which would leave the probes already running unobserved.
async function probeInstalledAcpAgent(
  record: AcpInstalledAgentRecord,
  options: {
    baseEnv?: NodeJS.ProcessEnv;
    resolveOpenCodeRuntimeConfig?: () => Promise<OpenCodeRuntimeConfig | undefined> | OpenCodeRuntimeConfig | undefined;
    resolveProviderEnvOverlay?: (backend: string) => Promise<ResolvedProviderEnvOverlay | undefined>;
    readProviderEnvRevision?: (backend: string) => string | undefined;
    cwd: string;
    probeTimeoutMs?: number;
    report: (
      registryId: string,
      update: ProviderCatalogRefreshProviderUpdate,
    ) => void;
    signal?: AbortSignal;
  },
): Promise<AcpProbeOutcome> {
  const registryId = record.registryId;
  // Keep what the last completed probe learned about this runtime.
  const cancelled: AcpProbeOutcome = {
    record,
    update: { status: "cancelled" },
  };
  if (options.signal?.aborted) {
    return cancelled;
  }
  try {
    const probe = await probeAcpRuntimeCapabilities(
      record,
      options.cwd,
      options.probeTimeoutMs,
      {
        ...(options.baseEnv ? { baseEnv: options.baseEnv } : {}),
        ...(options.resolveOpenCodeRuntimeConfig
          ? { resolveOpenCodeRuntimeConfig: options.resolveOpenCodeRuntimeConfig }
          : {}),
        // The agent's Settings environment rows, so the probe reaches the
        // endpoint and account its turns use.
        ...(options.resolveProviderEnvOverlay
          ? { resolveProviderEnvOverlay: () => options.resolveProviderEnvOverlay!(record.backendId) }
          : {}),
        providerEnvRevision: options.readProviderEnvRevision?.(record.backendId),
        ...(options.signal ? { signal: options.signal } : {}),
        onStage: (stage) =>
          options.report(registryId, { status: "running", detail: stage }),
      },
    );
    return {
      record: probe.record,
      update: probe.error !== undefined
        ? { status: "failed", error: probe.error }
        : { status: "succeeded", ...modelCountOf(probe.record) },
      ...(probe.actionRequired ? { actionRequired: true } : {}),
    };
  } catch (error) {
    if (options.signal?.aborted) {
      return cancelled;
    }
    const message = error instanceof Error ? error.message : String(error);
    return { record, update: { status: "failed", error: message } };
  }
}

async function listInstalledAndLocalAcpAgents(
  store: AcpAgentService,
  options?: {
    permit?: ProviderDiscoveryPermit;
    readProviders?: DesktopSettingsService["readProvidersConfig"];
    resolveOpenCodeRuntimeConfig?: () => Promise<OpenCodeRuntimeConfig | undefined> | OpenCodeRuntimeConfig | undefined;
    resolveProviderEnvOverlay?: (backend: string) => Promise<ResolvedProviderEnvOverlay | undefined>;
    /** Revision of an agent's environment rows; a change makes its cached capabilities stale. */
    readProviderEnvRevision?: (backend: string) => string | undefined;
    refreshLocal?: boolean;
    force?: boolean;
    probeCapabilities?: boolean;
    registryIds?: readonly string[];
    env?: NodeJS.ProcessEnv;
    progress?: ProviderCatalogRefreshProgress;
  },
): Promise<AcpInstalledAgentRecord[]> {
  const antigravityRevision = antigravityDiscoveryRevision;
  const grokRevision = grokDiscoveryRevision;
  const opencodeRevision = opencodeDiscoveryRevision;
  const readProviders = options?.readProviders ?? (() => getDesktopSettingsService().readProvidersConfig());
  const superseded = (record: AcpInstalledAgentRecord) => {
    if (record.registryId === "antigravity") {
      if (antigravityRevision !== antigravityDiscoveryRevision) return true;
      const fingerprint = providerProjectionForRegistryId(readProviders(), record.registryId)?.dependencyFingerprint;
      return record.configDependencyFingerprint !== fingerprint;
    }
    if (record.registryId === "grok") {
      if (grokRevision !== grokDiscoveryRevision) return true;
      const fingerprint = providerProjectionForRegistryId(readProviders(), record.registryId)?.dependencyFingerprint;
      return record.configDependencyFingerprint !== fingerprint;
    }
    if (record.registryId === "opencode") {
      if (opencodeRevision !== opencodeDiscoveryRevision) return true;
      const fingerprint = providerProjectionForRegistryId(readProviders(), record.registryId)?.dependencyFingerprint;
      return record.configDependencyFingerprint !== fingerprint;
    }
    return false;
  };
  const installed = store.listInstalledAgents();
  let discovered: AcpInstalledAgentRecord[] = [];
  const progress = options?.progress;
  // Only a provider's final answer is recorded, so a discovery failure can
  // still answer every provider nothing else reached.
  const answered = new Set<string>();
  const report = (
    registryId: string,
    update: ProviderCatalogRefreshProviderUpdate,
  ): void => {
    if (update.status !== "running") {
      answered.add(registryId);
    }
    progress?.onProvider(registryId, update);
  };
  let discoveryRegistryIds: string[] = [];
  if (options?.refreshLocal && !progress?.signal.aborted) {
    assertProviderDiscoveryPermit(options.permit, [
      "settings-user-action",
      "setup-user-action",
    ]);
    try {
      const providers = readProviders();
      const preferences: Record<string, AcpAgentPreference> = {};
      const requestedRegistryIds = LOCAL_ACP_REGISTRY_IDS.filter(
        (registryId) =>
          !options.registryIds || options.registryIds.includes(registryId),
      );
      discoveryRegistryIds = options.probeCapabilities === false
        ? requestedRegistryIds
        : requestedRegistryIds.filter((registryId) =>
            acpProviderEnabledFromSnapshot(providers, registryId),
          );
      progress?.onPhase("Finding installed CLIs");
      for (const registryId of discoveryRegistryIds) {
        const override = acpProviderCommandOverrideFromSnapshot(
          providers,
          registryId,
        );
        if (override) {
          preferences[registryId] = { overridePath: override };
        }
      }
      const fixtureDiscovery = resolveE2eAcpDiscoveryOptions(app?.isPackaged);
      discovered = (await discoverLocalAcpAgentRecords({
        enabledRegistryIds: discoveryRegistryIds,
        useManagedGrok: true,
        useManagedAntigravity: true,
        useManagedOpenCode: true,
        antigravitySelectionConfigPath: isBootstrapProfile()
          ? resolveBootstrapProfilePath("config.toml")
          : resolveActiveProfilePath("config.toml"),
        ...(Object.keys(preferences).length > 0 ? { preferences } : {}),
        ...(fixtureDiscovery ?? (options?.env ? { env: options.env } : {})),
      })).map((record) => {
        const configDependencyFingerprint = providerProjectionForRegistryId(
          providers,
          record.registryId,
        )?.dependencyFingerprint;
        return {
          ...record,
          ...(configDependencyFingerprint
            ? { configDependencyFingerprint }
            : {}),
        };
      });
      progress?.onPhase(undefined);
      const discoveryCwd = await ensureAcpRuntimeDiscoveryWorkspace();
      const now = Date.now();
      // `force` is reserved for explicit UI refresh/login actions. Gemini can
      // wait on a human browser OAuth round trip, so keep background
      // discovery bounded while giving those actions room.
      const probeTimeoutMs = options.force === true
        ? USER_INITIATED_ACP_PROBE_TIMEOUT_MS
        : undefined;
      const toProbe: AcpInstalledAgentRecord[] = [];
      for (const record of discovered) {
        if (superseded(record)) continue;
        if (record.installStatus !== "installed") {
          // Compatibility diagnostics (for example a legacy Python kimi-cli)
          // are durable records but must never inherit the previous usable
          // runtime/model cache or launch an ACP capability probe.
          store.upsertInstalledAgent(record);
          report(record.registryId, {
            status: "skipped",
            detail: record.incompatibleInstances?.length
              ? "Only an unsupported version is installed"
              : "Not installed",
          });
          continue;
        }
        const current = store.getInstalledAgent(record.backendId);
        const runtimeVersionChanged =
          record.version !== undefined
          && current?.version !== record.version;
        const runtimeChanged = runtimeVersionChanged
          || (current !== undefined
            && (current.installStatus !== "installed"
              || ((record.registryId === "gemini"
                || record.registryId === "antigravity"
                || record.registryId === "grok"
                || record.registryId === "opencode")
                && acpAgentLaunchIdentity(current) !== acpAgentLaunchIdentity(record))));
        const pwrAgentOwnedGrok = isPwrAgentOwnedGrokRuntime(record);
        const sameRuntime = current !== undefined && !runtimeChanged;
        const clearedObsoleteGrokError =
          hasObsoleteGrokMissingPermissionModeError(current);
        const carryCachedCapabilities =
          sameRuntime
          && !clearedObsoleteGrokError
          && hasSupportedCachedGrokCapabilities(current);
        const carryProbeMetadata =
          carryCachedCapabilities
          && (current?.runtimeCapabilities !== undefined || current?.lastDiscoveryError === undefined);
        const retainedDiscoveryError = retainedAcpDiscoveryErrorAfterMerge({
          cached: current,
          sameRuntime,
          carryCachedCapabilities,
        });
        const nextRecord = {
          ...record,
          runtimeCapabilities: carryCachedCapabilities
            ? current?.runtimeCapabilities
            : retainedManagedAntigravityCatalog(current, record),
          update: pwrAgentOwnedGrok ? undefined : current?.update,
          updateCommand: pwrAgentOwnedGrok
            ? undefined
            : current?.updateCommand,
          lastDiscoveredAt: carryProbeMetadata
            ? current?.lastDiscoveredAt
            : undefined,
          providerEnvRevision: carryProbeMetadata
            ? current?.providerEnvRevision
            : undefined,
          lastDiscoveryError: retainedDiscoveryError,
          installedAt: current?.installedAt ?? record.installedAt,
          updatedAt: Math.max(current?.updatedAt ?? 0, record.updatedAt),
        } satisfies AcpInstalledAgentRecord;
        if (
          options.probeCapabilities === false
          || !acpProviderEnabledFromSnapshot(providers, record.registryId)
        ) {
          store.upsertInstalledAgent(nextRecord);
          continue;
        }
        // Cheap local discovery (above) always runs to find newly-installed
        // agents and refresh version metadata. The EXPENSIVE runtime-capability
        // probe launches the agent over ACP, so gate it: only re-probe agents
        // that are undiscovered, stale, or version-changed (or when forced).
        // Otherwise persist the merged record carrying the cached capabilities
        // without launching anything.
        if (
          shouldReprobeAcpCapabilities(
            runtimeChanged || clearedObsoleteGrokError ? undefined : current,
            record.version,
            now,
            {
              ...(options?.force === true ? { force: true } : {}),
              providerEnvRevision: options.readProviderEnvRevision?.(record.backendId),
            },
          )
        ) {
          toProbe.push(nextRecord);
        } else {
          store.upsertInstalledAgent(nextRecord);
          report(record.registryId, {
            status: "succeeded",
            detail: "Recently checked",
            ...modelCountOf(nextRecord),
          });
        }
      }
      // Probes launch independent agents, so several run at once: one agent
      // that hangs on its request timeout must not hold back the others.
      // Each result is stored and reported the moment its probe finishes.
      const startedByBackend = new Map(
        toProbe.map((record) => [record.backendId, record]),
      );
      const probes = new IterableMapper(
        toProbe,
        (record) =>
          superseded(record)
            ? { record, update: { status: "cancelled" as const } }
            : probeInstalledAcpAgent(record, {
              ...(options.env ? { baseEnv: options.env } : {}),
              ...(options.resolveOpenCodeRuntimeConfig
                ? { resolveOpenCodeRuntimeConfig: options.resolveOpenCodeRuntimeConfig }
                : {}),
              ...(options.resolveProviderEnvOverlay
                ? { resolveProviderEnvOverlay: options.resolveProviderEnvOverlay }
                : {}),
              ...(options.readProviderEnvRevision
                ? { readProviderEnvRevision: options.readProviderEnvRevision }
                : {}),
              cwd: discoveryCwd,
              report,
              ...(probeTimeoutMs !== undefined ? { probeTimeoutMs } : {}),
              ...(progress ? { signal: progress.signal } : {}),
            }),
        { concurrency: ACP_PROBE_CONCURRENCY, maxUnread: ACP_PROBE_CONCURRENCY },
      );
      // Drain every probe before answering, even past a failed write: leaving
      // early would drop this pass from the coalescing set while sibling
      // agents are still being probed, inviting a second copy of each.
      let storeFailure: unknown;
      for await (const outcome of probes) {
        if (superseded(outcome.record)) continue;
        try {
          store.upsertInstalledAgent(
            keepConcurrentAcpDiscovery(
              store,
              outcome,
              startedByBackend.get(outcome.record.backendId),
            ),
          );
        } catch (error) {
          storeFailure ??= error;
          continue;
        }
        report(outcome.record.registryId, outcome.update);
      }
      if (storeFailure !== undefined) {
        throw storeFailure;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      settingsIpcLog.debug("local_acp_discovery_failed", { error: message });
      progress?.onPhase(undefined);
      for (const registryId of discoveryRegistryIds) {
        if (!answered.has(registryId)) {
          report(registryId, { status: "failed", error: message });
        }
      }
    }
  }
  const refreshedInstalled = options?.refreshLocal
    ? store.listInstalledAgents()
    : installed;
  const allowedInstalled = refreshedInstalled.filter(
    (record) => !isBannedAcpRegistryId(record.registryId),
  );
  const installedBackendIds = new Set(
    allowedInstalled.map((record) => record.backendId),
  );
  return [
    ...allowedInstalled,
    ...discovered.filter(
      (record) =>
        !installedBackendIds.has(record.backendId) &&
        !superseded(record) &&
        !isBannedAcpRegistryId(record.registryId),
    ),
  ];
}

export function keepConcurrentAcpDiscovery(
  store: Pick<AcpAgentService, "getInstalledAgent">,
  { record, update, actionRequired }: AcpProbeOutcome,
  started?: Pick<AcpInstalledAgentRecord, "lastDiscoveredAt" | "runtimeCapabilities">,
): AcpInstalledAgentRecord {
  const { registryId } = record;
  const recordActionRequired = acpDiscoveryActionRequiredMessage(
    registryId,
    record.lastDiscoveryError,
  );
  const freshActionRequired =
    actionRequired === true
    || (update.status === "failed"
      && (acpDiscoveryActionRequiredMessage(registryId, update.error) !== undefined
        || (recordActionRequired !== undefined && recordActionRequired === update.error)));
  if ((registryId !== "gemini" && registryId !== "antigravity" && registryId !== "grok")
    || (update.status === "succeeded" && record.runtimeCapabilities?.status !== "stale")
    || freshActionRequired) {
    return record;
  }
  const current = store.getInstalledAgent(record.backendId);
  if (!current || current.version !== record.version
    || acpAgentLaunchIdentity(current) !== acpAgentLaunchIdentity(record)) {
    return record;
  }
  // A live session or concurrent startup probe can learn an actionable
  // restriction while this probe runs.
  if (acpDiscoveryActionRequiredMessage(registryId, current.lastDiscoveryError)) {
    return {
      ...record,
      lastDiscoveryError: current.lastDiscoveryError,
      runtimeCapabilities: undefined,
      lastDiscoveredAt: undefined,
    };
  }
  // A late failure or cancellation must not erase a newer successful Grok
  // discovery completed concurrently for the same runtime.
  if (
    registryId === "grok"
    && current.lastDiscoveredAt !== undefined
    && current.lastDiscoveryError === undefined
    && current.runtimeCapabilities?.status === "discovered"
    && hasSupportedCachedGrokCapabilities(current)
    && (current.lastDiscoveredAt !== (started?.lastDiscoveredAt ?? record.lastDiscoveredAt)
      || (started?.runtimeCapabilities === undefined && record.runtimeCapabilities === undefined))
  ) {
    return current;
  }
  // A late probe with only carried models must not replace a fresh catalog.
  return registryId === "antigravity"
    && record.runtimeCapabilities?.status === "stale"
    && current.runtimeCapabilities?.status === "discovered"
    && current.lastDiscoveredAt !== undefined
    ? current : record;
}

function acpAgentSettingsEntry(params: {
  agent: AcpRegistryAgentWithPolicy;
  installed?: AcpInstalledAgentRecord;
  registryService: AcpRegistryService;
}): AcpAgentSettingsEntry | undefined {
  if (params.installed) {
    return installedAcpAgentSettingsEntry(params.installed, params.agent);
  }

  const distribution = selectAcpDistribution(params.agent);
  if (!distribution) {
    const displayDistribution = params.agent.distributions[0];
    if (!displayDistribution) {
      return undefined;
    }
    return {
      backendId: params.agent.backendId,
      registryId: params.agent.id,
      name: params.agent.name,
      description: params.agent.description,
      version: params.agent.version,
      license: params.agent.license,
      authors: params.agent.authors,
      repositoryUrl: params.agent.repositoryUrl,
      websiteUrl: params.agent.websiteUrl,
      distributionKind: displayDistribution.kind,
      distributionSource: describeDistributionSource(displayDistribution),
    installable: false,
      installed: false,
      installStatus: "unavailable",
      authStatus: params.agent.auth.required ? "required" : "not-required",
      verificationStatus: params.agent.verificationStatus,
      allowlistRuleId: params.agent.allowlist.allowed
        ? params.agent.allowlist.ruleId
        : undefined,
    unavailableReason: "Install is not supported. Install the agent separately and run Discover new.",
    };
  }
  const distributionPolicy = params.registryService.evaluateDistribution(
    params.agent,
    distribution,
  );
  return {
    backendId: params.agent.backendId,
    registryId: params.agent.id,
    name: params.agent.name,
    description: params.agent.description,
    version: params.agent.version,
    license: params.agent.license,
    authors: params.agent.authors,
    repositoryUrl: params.agent.repositoryUrl,
    websiteUrl: params.agent.websiteUrl,
    distributionKind: distribution.kind,
    distributionSource: describeDistributionSource(distribution),
    installable: false,
    installed: false,
    installStatus: "unavailable",
    authStatus: params.agent.auth.required ? "required" : "not-required",
    verificationStatus: distributionPolicy.verificationStatus,
    allowlistRuleId: distributionPolicy.allowlist.allowed
      ? distributionPolicy.allowlist.ruleId
      : undefined,
    unavailableReason:
      distributionPolicy.unavailableReason ??
      params.agent.unavailableReason ??
      "Install is not supported. Install the agent separately and run Discover new.",
  };
}

export function installedAcpAgentSettingsEntry(
  record: AcpInstalledAgentRecord,
  registryAgent?: AcpRegistryAgent,
): AcpAgentSettingsEntry {
  const agent = registryAgent ?? record.registryAgent;
  // Reads without a discovery pass (`refresh: false`) serve the durable record
  // as-is, so a vendor update status written while a vendor binary was active
  // would still reach the renderer after the PwrAgent build became the runtime.
  // Drop it at the boundary: the runtime in effect owns the update story.
  const pwrAgentOwnedGrok = isPwrAgentOwnedGrokRuntime(record);
  const actionRequired = record.installStatus === "installed"
    ? installedAcpRecordActionRequiredMessage(record)
    : undefined;
  const runtimeCapabilities = hasSupportedCachedGrokCapabilities(record)
    ? record.runtimeCapabilities
    : undefined;
  const visibleDiscoveryError = hasObsoleteGrokMissingPermissionModeError(record)
    ? undefined
    : record.lastDiscoveryError;
  return {
    backendId: record.backendId,
    registryId: record.registryId,
    name: record.registryId === "antigravity" ? ANTIGRAVITY_ACP_STRATEGY.displayName : record.name,
    description: agent?.description,
    version: record.version,
    license: agent?.license,
    authors: agent?.authors ?? [],
    repositoryUrl: agent?.repositoryUrl,
    websiteUrl: agent?.websiteUrl,
    distributionKind: record.distributionKind,
    distributionSource: record.distributionSource,
    installable: false,
    installed: record.installStatus === "installed",
    installStatus: record.installStatus,
    authStatus: record.authStatus,
    verificationStatus: record.verificationStatus,
    allowlistRuleId: record.allowlistRuleId,
    installedAt: record.installedAt,
    updatedAt: record.updatedAt,
    lastError: record.lastError,
    lastDiscoveredAt: record.lastDiscoveredAt,
    lastDiscoveryError: actionRequired ?? visibleDiscoveryError,
    ...(actionRequired ? { unavailableReason: actionRequired } : {}),
    runtime: runtimeCapabilities,
    update: pwrAgentOwnedGrok ? undefined : record.update,
    ...(pwrAgentOwnedGrok ? { pwrAgentManagedRuntime: true } : {}),
    ...(record.instances !== undefined ? { instances: record.instances } : {}),
    ...(record.incompatibleInstances !== undefined
      ? { incompatibleInstances: record.incompatibleInstances }
      : {}),
    ...(record.rejectedInstances !== undefined
      ? { rejectedInstances: record.rejectedInstances }
      : {}),
    ...(record.activeCommand !== undefined
      ? { activeCommand: record.activeCommand }
      : {}),
  };
}

function selectAcpDistribution(
  agent: Pick<AcpRegistryAgent, "distributions">,
  preferredKind?: AcpRegistryDistribution["kind"],
): AcpRegistryDistribution | undefined {
  return selectAcpDistributionForCurrentPlatform(agent.distributions, preferredKind);
}

async function resolveCodexCommandForProfileWorkflow(
  service: DesktopSettingsService,
): Promise<string> {
  const command = (await service.resolveCodexCommand()).command;
  // Codex login and auth-status spawn this command the same way the transport
  // and the credential tester do, so they need the same Windows shim redirect.
  // Without it a `.ps1` reaching us from a stale cache launches threads fine
  // while onboarding login fails, which is the split this redirect exists to
  // prevent.
  return resolveWindowsCodexLaunchCommand({ command });
}

/**
 * Resolve the `CODEX_HOME` path for a profile name. Empty string is
 * treated as "the Codex system default" (`~/.codex/`) — used by the
 * Shared-mode auth status check on the onboarding wizard, where the
 * operator's chosen path is "reuse the existing Codex login" and the
 * wizard needs to verify that login exists before letting them Finish.
 * Any other invalid name still throws — the caller passes either a
 * valid profile name (`personal`, `work`, …) or the empty sentinel.
 */
function resolveRequiredCodexProfileHome(profile: string): string {
  if (profile === "") {
    return resolveDefaultCodexHome();
  }
  const codexHome = resolveCodexHomeForProfile(profile);
  if (!codexHome) {
    throw new Error("A named Codex profile is required.");
  }
  return codexHome;
}


const RECENT_PROJECT_DISCOVERY_TIMEOUT_MS = 20_000;
const recentProjectDiscoveryRuns = new RecentProjectDiscoveryRuns();

/**
 * Get started's recent projects. Codex answers `thread/list` from a
 * one-off App Server on the login the new profile will use: the registry's
 * own lists serve no thread data in the bootstrap profile, by design, and
 * defer Codex until first run ends. Claude Code answers through the Agent
 * SDK, which can read history during bootstrap too.
 */
async function discoverRecentProjectsForOnboarding(
  service: DesktopSettingsService,
  request: DiscoverRecentProjectsRequest,
  signal: AbortSignal,
): Promise<DiscoverRecentProjectsResponse> {
  const bootstrap = isBootstrapProfile();
  // The Claude Code history part reads nothing else, so it waits on nothing else.
  const readsAgents = request.part !== "claude-history";
  const includeCodex = request.part !== "claude-history" && request.includeCodex;
  const command = includeCodex
    ? await resolveCodexCommandForProfileWorkflow(service).catch(() => undefined)
    : undefined;
  const codexHome = bootstrap
    ? resolveDefaultCodexHome()
    : service.readCodexProfiles().effectiveCodexHome;
  const deadlineAt = Date.now() + RECENT_PROJECT_DISCOVERY_TIMEOUT_MS;
  const registry = bootstrap || !readsAgents ? undefined : getDesktopBackendRegistry();
  const acpLabels = new Map<string, string>();
  const response = await discoverRecentProjects({
    part: request.part,
    includeCodex,
    platform: process.platform,
    signal,
    readCodexDirectories: command
      ? async () => await readRecentCodexDirectories(
        () => new CodexAppServerClient({
          command,
          env: { ...process.env, CODEX_HOME: codexHome },
        }),
        { deadlineAt, signal },
      )
      : undefined,
    readClaudeCodeDirectories: async (claudeSignal) => {
      const policy = getOwnerHostServices().runtimePolicy;
      if (policy && !policy.enabledBackends.includes("claude")) return undefined;
      // The backend uses this same login-shell environment for its profile
      // account. Per-thread shell overrides apply only to those threads.
      const env = claudeEnvironment(await service.resolveTerminalSpawnEnvAsync());
      claudeSignal.throwIfAborted();
      const installation = await inspectClaudeInstallation({ env, signal: claudeSignal });
      claudeSignal.throwIfAborted();
      if (!isClaudeInstallationAvailable(installation)) return undefined;
      // Use the worker even when CLAUDE_CONFIG_DIR matches, so a cancelled
      // or timed-out discovery can stop reading immediately.
      const reader = openClaudeSessionReader(env, {
        workerPath: resolveMainEntryPath("claude-session-reader-worker.js", __dirname),
      });
      using _abort = addAbortListener(claudeSignal, () => reader.close());
      try {
        return await reader.listRecentDirectories();
      } finally {
        reader.close();
      }
    },
    listPwrAgentThreads: registry
      ? async () => {
        const [threads, backends] = await Promise.all([
          // The read-only projection: no navigation or list maintenance.
          registry.listThreadSearchCandidates({ deadlineAt }),
          registry.listBackends({ includeUnavailable: true }).catch(() => undefined),
        ]);
        for (const backend of backends?.backends ?? []) acpLabels.set(backend.kind, backend.label);
        return threads;
      }
      : undefined,
    labelFor: (agent) => agent === "codex"
      ? "Codex"
      : agent === "claude"
        ? "Claude Code"
        : acpLabels.get(agent) ?? agent,
    resolveProjectRoot: async (folder) => {
      const resolved = await resolveDirectoryRegistrationRoot(folder);
      return resolved.ok ? resolved.directoryPath : undefined;
    },
  });
  return response;
}

const pendingCodexProviderRecovery = new Map<string, { work?: Promise<void> }>();

async function checkCodexProfileAuthStatus(
  service: DesktopSettingsService,
  request: CheckDesktopCodexAuthProfileStatusRequest,
): Promise<CheckDesktopCodexAuthProfileStatusResponse> {
  const profile =
    request.profile.trim() === "" ? "" : normalizeProfileName(request.profile);
  if (request.profile.trim() !== "" && !profile) {
    throw new Error(
      `Codex profile name "${request.profile}" must contain at least one letter or number.`,
    );
  }
  const codexHome = resolveRequiredCodexProfileHome(profile);
  const command = await resolveCodexCommandForProfileWorkflow(service);
  const result = await collectCodexStatus(command, codexHome);
  let authenticated = result.code === 0;
  let verificationError: string | undefined;
  if (authenticated && codexAuthState.isBlocked(codexHome)) {
    // CLI login status only proves a credential exists. A fresh app-server
    // must successfully use it before ordinary clients may resume.
    const client = new CodexAppServerClient({
      command,
      env: { ...process.env, CODEX_HOME: codexHome },
      authenticationRecovery: true,
    });
    try {
      await client.readRateLimits();
      pendingCodexProviderRecovery.set(codexHome.replace(/\\/g, "/"), {});
      codexAuthState.verified(codexHome);
    } catch {
      authenticated = false;
      verificationError = "Codex authentication is still rejected. Complete login, then check status again.";
    } finally {
      await client.close();
    }
  }
  const recoveryKey = codexHome.replace(/\\/g, "/");
  const recovery = pendingCodexProviderRecovery.get(recoveryKey);
  if (authenticated && recovery
    && service.readCodexProfiles().effectiveCodexHome.replace(/\\/g, "/") === recoveryKey) {
    // Authentication can be valid while provider/navigation recovery is still
    // unfinished. Keep failures retryable through a later explicit status check.
    recovery.work ??= getDesktopBackendRegistry().refreshCodexAfterAuthentication(
      issueProviderDiscoveryPermit("settings-user-action"),
    ).then(() => {
      if (pendingCodexProviderRecovery.get(recoveryKey) === recovery) {
        pendingCodexProviderRecovery.delete(recoveryKey);
      }
    }).finally(() => { recovery.work = undefined; });
    await recovery.work;
  }
  // When the CLI reports authenticated, surface the JWT-derived identity
  // fields too — the onboarding wizard's name+login step renders them
  // inline so the operator can confirm they signed in with the right
  // account (and at the expected plan tier) before moving on.
  const authInfo = authenticated ? readCodexAuthInfo(codexHome) : {};
  return {
    profile,
    codexHome,
    authenticated,
    status:
      result.code === null
        ? "failed"
        : authenticated
          ? "authenticated"
          : "unauthenticated",
    ...(verificationError || result.detail ? { detail: verificationError ?? result.detail } : {}),
    ...(authInfo.email ? { email: authInfo.email } : {}),
    ...(authInfo.planType ? { planType: authInfo.planType } : {}),
  };
}



function messagingPatchTouchesRuntime(
  patch: DesktopSettingsConfigPatch | undefined,
): boolean {
  return patch?.messaging !== undefined;
}

function messagingSecretTouchesRuntime(
  secret: DesktopSettingsSecretName,
): boolean {
  // Delegates to the shared predicate so the renderer's onboarding
  // wizard and the main-process IPC layer agree on which secret
  // names should re-evaluate the runtime when they change.
  return isMessagingRuntimeSecret(secret);
}

async function applyLatestMessagingRuntimeConfig(
  service: DesktopSettingsService,
): Promise<void> {
  const runtime = getDesktopMessagingRuntime();
  const runtimeOverride = resolveRuntimeMessagingOverride();
  await getRuntimeMessagingLeaseCoordinator().applyLatestConfig(
    runtime,
    (options) =>
      loadDesktopMessagingConfigFromSettings(service, process.env, options),
    {
      logStartupEligibility: true,
      allowStart: !runtimeOverride.disabled || runtime.isEnabled(),
    },
  );
}

function readMessagingRuntimeState() {
  return {
    lease: getRuntimeMessagingLeaseCoordinator().snapshot(),
    enabled: getDesktopMessagingRuntime().isEnabled(),
  };
}

function resolveRuntimeMessagingState(
  messaging: DesktopSettingsSnapshot["messaging"],
  runtime: DesktopSettingsSnapshot["runtime"]["messaging"],
  { lease: leaseSnapshot, enabled }: ReturnType<typeof readMessagingRuntimeState>,
): DesktopSettingsSnapshot["runtime"]["messaging"] {
  const leaseOverrideActive = leaseSnapshot.disabledReasonKind === "lease_held";
  const overrideActive =
    runtime.overrideActive === true || leaseOverrideActive;
  const runtimeEnabled = overrideActive
    ? enabled
    : messaging.enabled.value;
  const disabledReason =
    leaseSnapshot.disabledReason ?? runtime.disabledReason;
  const disabledReasonKind =
    leaseSnapshot.disabledReasonKind
    ?? runtime.disabledReasonKind;
  return {
    ...runtime,
    disabled: overrideActive
      ? !runtimeEnabled
      : messaging.enabled.value === false,
    overrideActive,
    ...(disabledReason ? { disabledReason } : {}),
    ...(disabledReasonKind ? { disabledReasonKind } : {}),
    ...(leaseSnapshot.leaseHolder
      ? { leaseHolder: leaseSnapshot.leaseHolder }
      : {}),
  };
}

/**
 * One inspector per main process, so its path cache survives a Settings
 * pane closing and reopening. Constructed lazily because the guard suites
 * import this module without ever calling a signature handler.
 */
let inspector: CodeSignatureInspector | undefined;

function codeSignatureInspector(): CodeSignatureInspector {
  inspector ??= new CodeSignatureInspector();
  return inspector;
}

function selectedCodexSelectionFromSnapshot(
  snapshot: DesktopSettingsSnapshot,
): { command?: string; version?: string } {
  const discovery = snapshot.models.codex.discovery;
  const selected = discovery.candidates.find((candidate) =>
    (discovery.selectedCommand
      ? candidate.command === discovery.selectedCommand
      : candidate.selected)
    && isValidatedDiscoveryCandidate(candidate),
  );
  return selected
    ? {
        command: selected.command,
        ...(selected.version ? { version: selected.version } : {}),
      }
    : {};
}

function applyRuntimeMessagingSnapshot(
  snapshot: DesktopSettingsSnapshot,
  runtimeState: ReturnType<typeof readMessagingRuntimeState>,
): DesktopSettingsSnapshot {
  return {
    ...snapshot,
    runtime: {
      ...snapshot.runtime,
      messaging: resolveRuntimeMessagingState(
        snapshot.messaging,
        snapshot.runtime.messaging,
        runtimeState,
      ),
    },
  };
}

function applyRuntimeMessagingProjection(
  projection: DesktopMessagingSettingsProjection,
  runtimeState: ReturnType<typeof readMessagingRuntimeState>,
): DesktopMessagingSettingsProjection {
  return {
    ...projection,
    runtime: resolveRuntimeMessagingState(
      projection.messaging,
      projection.runtime,
      runtimeState,
    ),
  };
}

async function resolveMessagingContact(
  service: DesktopSettingsService,
  request: DesktopMessagingContactLookupRequest,
): Promise<DesktopMessagingContactLookupResponse> {
  const id = request.id.trim();
  if (!id) {
    return {
      status: "failed",
      id,
      errorMessage: "ID is required.",
    };
  }

  switch (request.platform) {
    case "telegram": {
      if (request.kind !== "user" && request.kind !== "supergroup") {
        return unsupportedLookup(request);
      }
      const botToken = service.resolveTelegramBotTokenSync();
      if (!botToken) return { status: "unset", id };
      const provider = await import("@pwragent/messaging-provider-telegram");
      return sanitizeMessagingContactLookupResponse(
        await provider.resolveContact(
          { botToken },
          { id, kind: request.kind },
        ),
      );
    }
    case "discord": {
      if (request.kind !== "user" && request.kind !== "guild") {
        return unsupportedLookup(request);
      }
      const botToken = service.resolveDiscordBotTokenSync();
      if (!botToken) return { status: "unset", id };
      const provider = await import("@pwragent/messaging-provider-discord");
      return sanitizeMessagingContactLookupResponse(
        await provider.resolveContact(
          { botToken },
          { id, kind: request.kind },
        ),
      );
    }
    case "mattermost": {
      if (request.kind !== "user") {
        return unsupportedLookup(request);
      }
      const botToken = service.resolveMattermostBotTokenSync();
      const serverUrl = service.resolveMattermostServerUrlSync();
      if (!botToken || !serverUrl) return { status: "unset", id };
      const provider = await import("@pwragent/messaging-provider-mattermost");
      return sanitizeMessagingContactLookupResponse(
        await provider.resolveContact(
          { botToken, serverUrl },
          { id, kind: request.kind },
        ),
      );
    }
    case "slack": {
      if (
        request.kind !== "user"
        && request.kind !== "workspace"
        && request.kind !== "channel"
      ) {
        return unsupportedLookup(request);
      }
      const botToken = service.resolveSlackBotTokenSync();
      if (!botToken) return { status: "unset", id };
      const provider = await import("@pwragent/messaging-provider-slack");
      return sanitizeMessagingContactLookupResponse(
        await provider.resolveContact(
          { botToken },
          { id, kind: request.kind },
        ),
      );
    }
    case "feishu": {
      if (
        request.kind !== "user"
        && request.kind !== "chat"
        && request.kind !== "tenant"
      ) {
        return unsupportedLookup(request);
      }
      const appId = service.resolveFeishuAppIdSync();
      const appSecret = service.resolveFeishuAppSecretSync();
      const tenantUrl = service.resolveFeishuTenantUrlSync();
      if (!appId || !appSecret || !tenantUrl) return { status: "unset", id };
      const provider = await import("@pwragent/messaging-provider-feishu");
      return sanitizeMessagingContactLookupResponse(
        await provider.resolveContact(
          { appId, appSecret, tenantUrl },
          { id, kind: request.kind },
        ),
      );
    }
    case "line": {
      return unsupportedLookup(request);
    }
  }
}

function sanitizeMessagingContactLookupResponse(
  response: DesktopMessagingContactLookupResponse,
): DesktopMessagingContactLookupResponse {
  const displayName = sanitizeMessagingContactLabel(response.displayName);
  const handle = sanitizeMessagingContactHandle(response.handle);
  return {
    ...response,
    displayName: displayName || undefined,
    handle: handle ? `@${handle}` : undefined,
  };
}

/**
 * Whether the OS has an app for a URL's scheme. Handing an unclaimed scheme
 * to `shell.openExternal` can put up the OS's own "no application" prompt
 * before it fails, so ask first.
 */
function hasProtocolHandler(url: string): boolean {
  try {
    return app.getApplicationNameForProtocol(url) !== "";
  } catch {
    return false;
  }
}

function unsupportedLookup(
  request: DesktopMessagingContactLookupRequest,
): DesktopMessagingContactLookupResponse {
  return {
    status: "unsupported",
    id: request.id.trim(),
    errorMessage: `${request.platform} cannot resolve ${request.kind} contacts.`,
  };
}

/**
 * Process-singleton credential tester. Reads its dependencies from
 * the active settings service so each probe uses the freshest token /
 * path even after a config rewrite. Cached `lastResult` survives
 * IPC handler re-registration (e.g. test-suite reloads), but resets
 * on full process restart — that's the right granularity for a
 * "manually run" diagnostic.
 *
 * All resolvers (settings + messaging-runtime) are GETTERS, not
 * captured references. The tester is constructed once per process
 * but the underlying singletons can be replaced (profile switch,
 * hot-reload during dev, test-suite re-init); resolving lazily on
 * each call ensures the tester always talks to the live instance.
 * Capturing `service` directly at construction would silently call
 * into a stale settings service after a swap.
 */
let credentialTesterInstance: CredentialTester | undefined;

function getCredentialTester(
  service?: DesktopSettingsService,
): CredentialTester {
  if (!credentialTesterInstance) {
    const resolveService = (): DesktopSettingsService =>
      service ?? getDesktopSettingsService();
    credentialTesterInstance = new CredentialTester({
      resolveTelegramBotToken: () =>
        resolveService().resolveTelegramBotTokenSync(),
      resolveDiscordBotToken: () =>
        resolveService().resolveDiscordBotTokenSync(),
      resolveMattermostBotToken: () =>
        resolveService().resolveMattermostBotTokenSync(),
      resolveMattermostServerUrl: () =>
        resolveService().resolveMattermostServerUrlSync(),
      resolveSlackBotToken: () =>
        resolveService().resolveSlackBotTokenSync(),
      resolveSlackAppToken: () =>
        resolveService().resolveSlackAppTokenSync(),
      resolveFeishuAppId: () =>
        resolveService().resolveFeishuAppIdSync(),
      resolveFeishuAppSecret: () =>
        resolveService().resolveFeishuAppSecretSync(),
      resolveFeishuTenantUrl: () =>
        resolveService().resolveFeishuTenantUrlSync(),
      resolveLineChannelAccessToken: () =>
        resolveService().resolveLineChannelAccessTokenSync(),
      resolveCodexCommand: async () => {
        try {
          return (await resolveService().resolveCodexCommand()).command;
        } catch {
          return undefined;
        }
      },
      validateMessagingCredentials: (request) =>
        getDesktopMessagingRuntime().requestCredentialValidation(request),
      checkClaude: async () => {
        const response = await getDesktopBackendRegistry().listBackends(
          { includeUnavailable: true, refreshModels: "claude" },
          issueProviderDiscoveryPermit("settings-user-action"),
        );
        return response.backends.find((backend) => backend.kind === "claude")?.claude;
      },
      checkDecisionProvider: async (provider) => await checkDecisionProvider(provider, {
        settings: resolveService().resolveDecisionModelSettings(),
        apiKey: await resolveService().resolveDecisionApiKey(provider),
      }),
    });
  }
  return credentialTesterInstance;
}

function startupCredentialResult(
  kind: SettingsCredentialTestKind,
): SettingsCredentialTestResult | undefined {
  if (
    kind !== "telegram"
    && kind !== "discord"
    && kind !== "mattermost"
    && kind !== "slack"
    && kind !== "feishu"
  ) {
    return undefined;
  }
  const metadata = getDesktopMessagingRuntime().getPlatformCredentialMetadata(kind);
  if (!metadata) return undefined;
  return {
    kind,
    status: "ok",
    testedAt: metadata.observedAt,
    durationMs: 0,
    ...(metadata.account !== undefined ? { account: metadata.account } : {}),
    ...(metadata.detail !== undefined ? { detail: metadata.detail } : {}),
  };
}

/** For tests / shutdown — reset the singleton tester. */
function disposeCredentialTester(): void {
  credentialTesterInstance = undefined;
}

let providerCatalogRefresh: ProviderCatalogRefreshCoordinator | undefined;

/**
 * The Settings "Refresh all providers" action: Codex model discovery plus a
 * forced probe of every enabled ACP provider, with progress and Cancel.
 */
function createProviderCatalogRefresh(
  service?: DesktopSettingsService,
): ProviderCatalogRefreshCoordinator {
  return new ProviderCatalogRefreshCoordinator({
    publish: (state) => {
      for (const webContents of subscribersForChannel(
        PROVIDER_CATALOG_REFRESH_EVENT_CHANNEL,
      )) {
        if (!webContents.isDestroyed() && !isFederationWindowWebContents(webContents)) {
          webContents.send(PROVIDER_CATALOG_REFRESH_EVENT_CHANNEL, state);
        }
      }
    },
    listAcpProviders: () => {
      const providers = getService(service).readProvidersConfig();
      return LOCAL_ACP_REGISTRY_IDS.filter(
        (registryId) =>
          !isBannedAcpRegistryId(registryId)
          && acpProviderEnabledFromSnapshot(providers, registryId),
      ).map((registryId) => ({
        id: registryId,
        label:
          ACP_LOCAL_AGENT_STRATEGIES.find((strategy) => strategy.id === registryId)
            ?.displayName ?? registryId,
      }));
    },
    refreshCodex: async (progress) => {
      const response = await getDesktopBackendRegistry().listBackends(
        { includeUnavailable: true, refreshModels: "codex" },
        issueProviderDiscoveryPermit("settings-user-action"),
        { onCodexConnected: progress.onConnected },
      );
      const codex = response.backends.find(
        (backend) => backend.kind === "codex",
      );
      if (!codex?.available) {
        throw new Error(codex?.unavailableReason || "Codex is unavailable.");
      }
      const models = codex.launchpadOptions?.models;
      return models ? { modelCount: models.length } : {};
    },
    refreshClaude: async () => {
      const response = await getDesktopBackendRegistry().listBackends(
        { includeUnavailable: true, refreshModels: "claude" },
        issueProviderDiscoveryPermit("settings-user-action"),
      );
      const claude = response.backends.find((backend) => backend.kind === "claude");
      return claude?.available
        ? { status: "succeeded", modelCount: claude.launchpadOptions?.models?.length }
        : { status: "skipped", detail: claude?.unavailableReason ?? "Claude is not installed." };
    },
    refreshAcp: async (progress) => {
      // A pass this request joins, or a result it reuses, reports nothing
      // per provider; answer those from the listing it returns.
      const answered = new Set<string>();
      const response = await listAcpAgentSettings(
        {
          discoveryIntent: "settings-user-action",
          force: true,
          refresh: true,
        },
        service,
        {
          ...progress,
          onProvider: (registryId, update) => {
            if (update.status !== "running") {
              answered.add(registryId);
            }
            progress.onProvider(registryId, update);
          },
        },
      );
      for (const entry of response.entries) {
        if (!answered.has(entry.registryId)) {
          progress.onProvider(
            entry.registryId,
            entry.installed
              ? { status: "succeeded", detail: "Updated by another refresh" }
              : { status: "skipped", detail: "Not installed" },
          );
        }
      }
    },
  });
}

const pendingSettingsWrites = new Set<Promise<unknown>>();

async function trackSettingsWrite<T>(write: Promise<T>): Promise<T> {
  pendingSettingsWrites.add(write);
  try {
    return await write;
  } finally {
    pendingSettingsWrites.delete(write);
  }
}

export function registerSettingsIpcHandlers(
  injectedService?: DesktopSettingsService,
  options?: {
    isOwnerRunning?: () => boolean;
    testEmbeddings?: () => Promise<SettingsCredentialTestResult>;
    managedEmbeddings?: ReturnType<typeof import("../../embeddings/managed-embedding-owner").createManagedEmbeddingOwner>;
    onConfigPatchWritten?: (patch: DesktopSettingsConfigPatch) => void | Promise<void>;
  },
): void {
  const isOwnerRunning = options?.isOwnerRunning ?? (() => true);
  const service = getService(injectedService);
  const messagingStateForReply = (atAdmission: ReturnType<typeof readMessagingRuntimeState>) =>
    isOwnerRunning() ? readMessagingRuntimeState() : atAdmission;
  registerReceivingFolderIpc();
  registerWorktreeFolderIpc(() => service.resolveWorktreeFolder());
  disposeAntigravitySetup?.();
  disposeAntigravitySetup = registerAntigravitySetupIpc({
    refresh: (probeCapabilities, installedCommand) => refreshAntigravitySetup(service, probeCapabilities, installedCommand),
    resolveProviderEnvOverlay: () => service.resolveCheckProviderEnvOverlay("acp:antigravity"),
    readBillingStatus: () => {
      const record = new AcpAgentService().getInstalledAgent("acp:antigravity");
      return getAntigravityBillingDetector().getStatus({
        capabilities: record?.runtimeCapabilities,
        commandIdentity: record?.launchDescriptor?.command ?? record?.activeCommand,
        canRefresh: Boolean(record?.launchDescriptor),
      });
    },
    refreshBillingStatus: async (signal) => {
      const store = new AcpAgentService();
      let record = store.getInstalledAgent("acp:antigravity");
      let launch = record?.launchDescriptor;
      if (!launch) {
        launch = await refreshAntigravitySetup(service, false).catch(() => undefined);
        record = store.getInstalledAgent("acp:antigravity");
      }
      const shellEnv = await service.resolveTerminalSpawnEnvAsync().catch(() => process.env);
      // A vault key row such as GEMINI_API_KEY bills Antigravity's turns to
      // that key, so the billing check sees the rows too.
      const overlay = await service.resolveCheckProviderEnvOverlay("acp:antigravity").catch(() => undefined);
      const env = overlay ? overlay.applyTo(shellEnv) : shellEnv;
      return await getAntigravityBillingDetector().refresh({
        launch,
        env,
        commandIdentity: launch?.command ?? record?.activeCommand,
        signal,
        force: true,
        assertOwnerAdmission: () => getDesktopBackendRegistry().assertOwnerAdmission(),
      });
    },
    onSignInCompleted: async (verifiedCommand) => {
      getAntigravityBillingDetector().recordOAuthSignIn({
        commandIdentity: verifiedCommand,
      });
    },
    onVerifiedSignIn: () => getDesktopBackendRegistry().confirmAntigravitySignIn(),
    // The same predicate that keeps the Grok vendor check out of E2E captures.
    updateChecksDisabled: grokUpdateChecksDisabled({ isPackaged: app?.isPackaged === true }),
  });
  disposeGrokSetup?.();
  disposeGrokSetup = registerGrokSetupIpc({
    refresh: (probeCapabilities) => refreshGrokSetup(service, probeCapabilities),
    updateChecksDisabled: grokUpdateChecksDisabled({ isPackaged: app?.isPackaged === true }),
    externalUpdate: {
      readTarget: () => externalGrokTarget(new AcpAgentService().getInstalledAgent("acp:grok")),
      resolveEnv: async () => await service.resolveTerminalSpawnEnvAsync()
        .catch(() => process.env),
      record: (target, result) => {
        const store = new AcpAgentService();
        const current = externalGrokTarget(store.getInstalledAgent("acp:grok"));
        // Discovery may have moved Grok to another command meanwhile; that
        // command's status is not this run's.
        if (!current || current.command !== target.command) return;
        store.upsertInstalledAgent({
          ...current.record,
          version: result.version,
          update: preserveGrokUpdateAcknowledgement(current.record.update, result.update),
          updateCommand: target.command,
        });
      },
      // The event the ACP adapter raises after its own update check; every
      // window's Grok notice re-reads on it.
      notifyUpdated: () => {
        void getDesktopBackendRegistry().publishLocalEvent({
          backend: "acp:grok",
          notification: {
            method: "backend/acpUpdateStatus/updated",
            params: { backend: "acp:grok" },
          },
        }).catch(() => undefined);
      },
    },
  });
  disposeOpenCodeSetup?.();
  disposeOpenCodeSetup = registerOpenCodeSetupIpc({
    refresh: (probeCapabilities) => refreshOpenCodeSetup(service, probeCapabilities),
    updateChecksDisabled: grokUpdateChecksDisabled({ isPackaged: app?.isPackaged === true }),
  });
  recentAcpRefreshes.clear();
  ipcMain.removeHandler(ACP_AGENTS_LIST_CHANNEL);
  ipcMain.handle(
    ACP_AGENTS_LIST_CHANNEL,
    async (
      event,
      request?: ListAcpAgentSettingsRequest,
    ): Promise<ListAcpAgentSettingsResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        return { fetchedAt: 0, entries: [] };
      }
      return await listAcpAgentSettings(request, service);
    },
  );

  providerCatalogRefresh?.dispose();
  const catalogRefresh = createProviderCatalogRefresh(service);
  providerCatalogRefresh = catalogRefresh;
  ipcMain.removeHandler(PROVIDER_CATALOG_REFRESH_START_CHANNEL);
  ipcMain.handle(
    PROVIDER_CATALOG_REFRESH_START_CHANNEL,
    async (event): Promise<ProviderCatalogRefreshState> => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error(
          "A remote window cannot refresh this machine's provider catalog.",
        );
      }
      return catalogRefresh.start();
    },
  );
  ipcMain.removeHandler(PROVIDER_CATALOG_REFRESH_CANCEL_CHANNEL);
  ipcMain.handle(
    PROVIDER_CATALOG_REFRESH_CANCEL_CHANNEL,
    async (
      event,
      request: CancelProviderCatalogRefreshRequest,
    ): Promise<ReadProviderCatalogRefreshResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        return {};
      }
      const state = catalogRefresh.cancel(request.runId);
      return state ? { state } : {};
    },
  );
  ipcMain.removeHandler(PROVIDER_CATALOG_REFRESH_READ_CHANNEL);
  ipcMain.handle(
    PROVIDER_CATALOG_REFRESH_READ_CHANNEL,
    async (event): Promise<ReadProviderCatalogRefreshResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        return {};
      }
      const state = catalogRefresh.read();
      return state ? { state } : {};
    },
  );

  ipcMain.removeHandler(ACP_AGENT_UPDATE_ACKNOWLEDGE_CHANNEL);
  ipcMain.handle(
    ACP_AGENT_UPDATE_ACKNOWLEDGE_CHANNEL,
    async (
      event,
      request: AcknowledgeAcpAgentUpdateRequest,
    ): Promise<AcknowledgeAcpAgentUpdateResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        return { applied: false };
      }
      const store = new AcpAgentService();
      const record = isAcpBackendId(request.backendId)
        ? store.getInstalledAgent(request.backendId)
        : undefined;
      if (
        !record?.update
        || record.update.status !== "available"
        || record.update.latestVersion !== request.latestVersion
      ) {
        return { applied: false };
      }
      const now = Date.now();
      const update = request.action === "dismiss"
        ? {
            ...record.update,
            dismissedAt: now,
            snoozedUntil: undefined,
          }
        : {
            ...record.update,
            dismissedAt: undefined,
            snoozedUntil: now + ACP_UPDATE_SNOOZE_MS,
          };
      store.upsertInstalledAgent({ ...record, update });
      return { applied: true, update };
    },
  );

  ipcMain.removeHandler(MANAGED_RUNTIME_PROGRESS_READ_CHANNEL);
  ipcMain.handle(
    MANAGED_RUNTIME_PROGRESS_READ_CHANNEL,
    (event): ManagedRuntimeProgress[] =>
      isFederationWindowWebContents(event?.sender)
        ? []
        : readManagedRuntimeProgress(),
  );

  ipcMain.removeHandler(TOKEN_MISER_READ_USAGE_CHANNEL);
  ipcMain.handle(TOKEN_MISER_READ_USAGE_CHANNEL, async () =>
    await service.readTokenMiserUsage(),
  );

  ipcMain.removeHandler(SETTINGS_DISCOVER_GITHUB_ENTERPRISE_CHANNEL);
  ipcMain.handle(SETTINGS_DISCOVER_GITHUB_ENTERPRISE_CHANNEL, async () =>
    await discoverGithubEnterpriseAccounts(service.resolveGhCommandPreference()),
  );

  ipcMain.removeHandler(SETTINGS_DISCOVER_FORGE_HOSTS_CHANNEL);
  ipcMain.handle(
    SETTINGS_DISCOVER_FORGE_HOSTS_CHANNEL,
    async (_event, request?: { provider?: unknown; recheck?: unknown }) => {
      const provider = isForgeKind(request?.provider) ? request.provider : "github";
      return await getForgeHostRegistry().discover(provider, { force: request?.recheck === true });
    },
  );

  ipcMain.removeHandler(SETTINGS_MANAGED_EMBEDDINGS_CHANNEL);
  ipcMain.handle(SETTINGS_MANAGED_EMBEDDINGS_CHANNEL, (event, action: unknown) => {
    const managed = options?.managedEmbeddings;
    if (!managed || !isOwnerRunning() || isFederationWindowWebContents(event.sender)) return null;
    if (action === "enable") managed.enable();
    else if (action === "cancel") managed.cancel();
    else if (action !== "status") throw new Error("Unknown local embedding setup action.");
    return managed.status();
  });

  ipcMain.removeHandler(SETTINGS_READ_CHANNEL);
  ipcMain.handle(
    SETTINGS_READ_CHANNEL,
    async (
      _event,
      _request?: ReadDesktopSettingsRequest,
    ): Promise<ReadDesktopSettingsResponse> =>
      await timeStartupProfileOperation({
        type: "ipc-main:readSettings",
        operation: async () => {
          // Reading settings can outlive its window and the owner that admitted it.
          const runtimeState = readMessagingRuntimeState();
          const snapshot = applyRuntimeMessagingSnapshot(
            await service.readSettingsProjection(),
            messagingStateForReply(runtimeState),
          );
          return { snapshot };
        },
      }),
  );

  ipcMain.removeHandler(SETTINGS_READ_BOOTSTRAP_CHANNEL);
  ipcMain.handle(
    SETTINGS_READ_BOOTSTRAP_CHANNEL,
    async (): Promise<ReadDesktopConfigBootstrapResponse> => {
      const store = getDesktopConfigStore();
      const fileStatus = store.fileStatus();
      const general = store.read("general");
      const markdown = general.settings.markdown;
      return {
        snapshot: {
          version: store.version(),
          configRevision: store.configRevision(),
          ...(fileStatus.kind === "invalid"
            ? { configError: fileStatus.error }
            : {}),
          appearance: general.appearance,
          onboarding: store.read("onboarding"),
          logs: resolveDesktopLogsViewerPreferences(store.read("ui").logs),
          htmlPreviewRunScripts: general.settings.htmlPreviewRunScripts ?? false,
          markdown: {
            incrementalRendering: markdown?.incrementalRendering
              ?? DESKTOP_MARKDOWN_RENDERING_DEFAULTS.incrementalRendering,
            mathRendering: markdown?.mathRendering
              ?? DESKTOP_MARKDOWN_RENDERING_DEFAULTS.mathRendering,
          },
        },
      };
    },
  );

  ipcMain.removeHandler(SETTINGS_READ_MESSAGING_CHANNEL);
  ipcMain.handle(
    SETTINGS_READ_MESSAGING_CHANNEL,
    async (): Promise<ReadDesktopMessagingSettingsResponse> => {
      const runtimeState = readMessagingRuntimeState();
      return {
        snapshot: applyRuntimeMessagingProjection(
          await service.readMessagingProjection(),
          messagingStateForReply(runtimeState),
        ),
      };
    },
  );

  ipcMain.removeHandler(SETTINGS_READ_FULL_ACCESS_POLICY_CHANNEL);
  ipcMain.handle(
    SETTINGS_READ_FULL_ACCESS_POLICY_CHANNEL,
    (): ReadDesktopFullAccessPolicyResponse => ({
      fullAccessRiskWarningDismissed:
        service.readFullAccessRiskWarningDismissed(),
    }),
  );

  ipcMain.removeHandler(SETTINGS_WRITE_CONFIG_CHANNEL);
  ipcMain.handle(
    SETTINGS_WRITE_CONFIG_CHANNEL,
    async (
      event,
      request: WriteDesktopSettingsConfigRequest,
    ): Promise<DesktopSettingsWriteResponse> => {
      if (request.patch.messaging?.telegram?.connections !== undefined) {
        throw new Error("Use Telegram connection setup to change these settings.");
      }
      if (request.patch.models?.embeddings?.managedLocal === true && (
        !options?.managedEmbeddings || !isOwnerRunning() || isFederationWindowWebContents(event?.sender)
        || service.readModelsConfig().embeddings?.managedLocal !== true
      )) throw new Error("Use local embedding setup to activate the managed model.");
      // A downloaded Git is chosen only through the managed-Git action,
      // which verifies the release first.
      if (request.patch.applications?.git) {
        delete request.patch.applications.git.managed;
        delete request.patch.applications.git.managedPrevious;
      }
      const discoveryPermit = (
        request.patch.models?.codex?.path !== undefined
        || request.patch.models?.codex?.managedBuilds !== undefined
        || request.patch.models?.codex?.managedBuildChannel !== undefined
        || request.patch.experimental?.tokenMiserEnabled !== undefined
      )
        ? issueProviderDiscoveryPermit("settings-user-action")
        : undefined;
      const runtimeState = readMessagingRuntimeState();
      const update = await trackSettingsWrite(service.writeConfigPatchTargeted(request.patch, discoveryPermit));
      if (isOwnerRunning()) {
        await options?.onConfigPatchWritten?.(request.patch);
      }
      const messagingChanged = messagingPatchTouchesRuntime(request.patch);
      if (isOwnerRunning()) {
        invalidateAcpRefreshCacheAfterWrite(request.patch);
        if (
          request.patch.applications?.gh?.hostSelection !== undefined
          || request.patch.applications?.gh?.allowedHosts !== undefined
          || request.patch.applications?.glab?.hostSelection !== undefined
          || request.patch.applications?.glab?.allowedHosts !== undefined
        ) {
          clearGitHubRemoteCache();
        }
        if (injectedService && messagingChanged) await applyLatestMessagingRuntimeConfig(service);
      }
      const snapshot = await service.readSettingsProjection();
      return {
        update,
        snapshot: applyRuntimeMessagingSnapshot(snapshot, messagingStateForReply(runtimeState)),
      };
    },
  );

  ipcMain.removeHandler(SETTINGS_REPLACE_SECRET_CHANNEL);
  ipcMain.handle(
    SETTINGS_REPLACE_SECRET_CHANNEL,
    async (
      _event,
      request: ReplaceDesktopSettingsSecretRequest,
    ): Promise<DesktopSettingsSecretWriteResponse> => {
      const state = await trackSettingsWrite(service.replaceSecret(request.secret, request.value));
      if (isOwnerRunning() && messagingSecretTouchesRuntime(request.secret)) {
        await applyLatestMessagingRuntimeConfig(service);
      }
      return { secret: request.secret, state };
    },
  );

  ipcMain.removeHandler(SETTINGS_CLEAR_SECRET_CHANNEL);
  ipcMain.handle(
    SETTINGS_CLEAR_SECRET_CHANNEL,
    async (
      _event,
      request: ClearDesktopSettingsSecretRequest,
    ): Promise<DesktopSettingsSecretWriteResponse> => {
      const state = await trackSettingsWrite(service.clearSecret(request.secret));
      if (isOwnerRunning() && messagingSecretTouchesRuntime(request.secret)) {
        await applyLatestMessagingRuntimeConfig(service);
      }
      return { secret: request.secret, state };
    },
  );

  ipcMain.removeHandler(SETTINGS_API_KEY_CREATE_CHANNEL);
  ipcMain.handle(
    SETTINGS_API_KEY_CREATE_CHANNEL,
    async (_event, request: CreateApiKeyRequest): Promise<ApiKeyMutationResponse> =>
      await service.createApiKey(request),
  );

  ipcMain.removeHandler(SETTINGS_API_KEY_UPDATE_CHANNEL);
  ipcMain.handle(
    SETTINGS_API_KEY_UPDATE_CHANNEL,
    async (_event, request: UpdateApiKeyRequest): Promise<ApiKeyMutationResponse> =>
      await service.updateApiKey(request),
  );

  ipcMain.removeHandler(SETTINGS_API_KEY_ROTATE_CHANNEL);
  ipcMain.handle(
    SETTINGS_API_KEY_ROTATE_CHANNEL,
    async (_event, request: RotateApiKeyRequest): Promise<ApiKeyMutationResponse> =>
      await service.rotateApiKey(request),
  );

  ipcMain.removeHandler(SETTINGS_API_KEY_DELETE_CHANNEL);
  ipcMain.handle(
    SETTINGS_API_KEY_DELETE_CHANNEL,
    async (_event, request: DeleteApiKeyRequest): Promise<ApiKeyMutationResponse> =>
      await service.deleteApiKey(request),
  );

  ipcMain.removeHandler(SETTINGS_API_KEY_PROMOTE_LEGACY_CHANNEL);
  ipcMain.handle(
    SETTINGS_API_KEY_PROMOTE_LEGACY_CHANNEL,
    async (_event, request: PromoteLegacyApiKeyRequest): Promise<ApiKeyMutationResponse> =>
      await service.promoteLegacyApiKey(request),
  );

  ipcMain.removeHandler(SETTINGS_API_KEY_TEST_CHANNEL);
  ipcMain.handle(
    SETTINGS_API_KEY_TEST_CHANNEL,
    async (_event, request: TestApiKeyRequest): Promise<TestApiKeyResponse> =>
      await service.testApiKey(request),
  );

  ipcMain.removeHandler(SETTINGS_SET_CODEX_MODEL_PROVIDER_KEY_CHANNEL);
  ipcMain.handle(
    SETTINGS_SET_CODEX_MODEL_PROVIDER_KEY_CHANNEL,
    async (
      _event,
      request: SetCodexModelProviderApiKeyRequest,
    ): Promise<SetCodexModelProviderApiKeyResponse> => {
      await service.setCodexModelProviderApiKey(request.providerId, request.apiKey);
      return { providerId: request.providerId, hasApiKey: Boolean(request.apiKey?.trim()) };
    },
  );

  ipcMain.removeHandler(SETTINGS_TEST_CODEX_MODEL_PROVIDER_CHANNEL);
  ipcMain.handle(
    SETTINGS_TEST_CODEX_MODEL_PROVIDER_CHANNEL,
    async (
      _event,
      request: TestCodexModelProviderRequest,
    ): Promise<CodexModelProviderTestResult> => {
      // Validate the draft exactly as a save would, so a test cannot reach a
      // URL that Settings would refuse to store.
      const [provider] = validateCodexModelProviders([request.provider]);
      // A stored key goes only to the URL it was saved with. A draft that
      // points somewhere else must bring its own key or select an eligible named key.
      const saved = service.resolveCodexModelProviders()
        .find((entry) => entry.id === provider.id);
      const namedKeyId = request.apiKeyId ?? provider.apiKeyId;
      const fromNamedKey = namedKeyId
        ? await service.resolveNamedApiKeyById(
            namedKeyId,
            "codex_model_provider",
            provider.baseUrl,
          )
        : undefined;
      const apiKey = request.apiKey?.trim()
        || fromNamedKey
        || (!namedKeyId && !saved?.apiKeyId && request.useStoredApiKey !== false && saved?.baseUrl === provider.baseUrl
          ? (await service.resolveCodexModelProviderKeys())[provider.id]
          : undefined);
      return await new CodexModelProviderCatalog({
        resolveProviders: () => [provider],
        resolveKeys: async () => (apiKey ? { [provider.id]: apiKey } : {}),
        resolveGateway: async (draft) => await service.resolveCodexProviderGateway(draft),
        verifyPortable: async (draft, key) => await verifyPortableProvider(draft, key,
          await resolveCodexCommandForProfileWorkflow(service),
          await service.resolveCodexProviderHeaderEnv(draft)),
      }).test(provider, apiKey);
    },
  );

  ipcMain.removeHandler(SETTINGS_REFRESH_CODEX_MODEL_PROVIDER_CATALOGS_CHANNEL);
  ipcMain.handle(
    SETTINGS_REFRESH_CODEX_MODEL_PROVIDER_CATALOGS_CHANNEL,
    // Reads the named saved providers' `GET /models` again (every provider's
    // without names), with each one's saved key, and publishes the result to
    // every window's model menus.
    async (event, request?: { providerIds?: unknown }): Promise<void> => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error(
          "A remote window cannot refresh this machine's Codex model providers.",
        );
      }
      const providerIds = Array.isArray(request?.providerIds)
        ? request.providerIds.filter((id): id is string => typeof id === "string")
        : undefined;
      await service.refreshCodexModelProviderCatalogs(providerIds);
    },
  );

  ipcMain.removeHandler(SETTINGS_SCAN_CODEX_MODEL_PROVIDER_IMPORTS_CHANNEL);
  ipcMain.handle(
    SETTINGS_SCAN_CODEX_MODEL_PROVIDER_IMPORTS_CHANNEL,
    async (event): Promise<CodexModelProviderImportScan> =>
      isFederationWindowWebContents(event?.sender)
        ? { candidates: [], skipped: [] }
        // Main picks the Codex homes. The request names no path, so a
        // renderer cannot use this to read an arbitrary file.
        : await scanCodexModelProviderImports(
          codexConfigHomesFromProfiles(service.readCodexProfiles()),
        ),
  );

  ipcMain.removeHandler(SETTINGS_READ_MANAGED_CODEX_TRACK_TAGS_CHANNEL);
  ipcMain.handle(
    SETTINGS_READ_MANAGED_CODEX_TRACK_TAGS_CHANNEL,
    async (event) =>
      isFederationWindowWebContents(event?.sender)
        ? undefined
        : await service.readManagedCodexTrackTags(),
  );

  ipcMain.removeHandler(SETTINGS_REFRESH_CODEX_DISCOVERY_CHANNEL);
  ipcMain.handle(
    SETTINGS_REFRESH_CODEX_DISCOVERY_CHANNEL,
    async (
      event,
      request: RefreshDesktopCodexDiscoveryRequest,
    ): Promise<ReadDesktopSettingsResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error(
          "A remote window cannot refresh or install this machine's Codex.",
        );
      }
      if (!request?.discoveryIntent) {
        throw new Error(
          "Codex discovery requires a Settings or setup user-action intent.",
        );
      }
      const before = service.readSelectedCodexSelection?.();
      const runtimeState = readMessagingRuntimeState();
      const snapshot = await service.refreshCodexDiscovery(
        issueProviderDiscoveryPermit(request.discoveryIntent),
        { installOpenAiCodex: request.installOpenAiCodex === true },
      );
      const after = selectedCodexSelectionFromSnapshot(snapshot);
      const discoveryErroredWithoutSelection =
        Boolean(snapshot.models.codex.discovery.error)
        && after.command === undefined;
      const selectionChanged =
        !discoveryErroredWithoutSelection
        && (before?.command !== after.command
          || before?.version !== after.version);
      if (selectionChanged && isOwnerRunning()) {
        await getDesktopBackendRegistry().invalidateProviderRuntimeSelections({
          acp: false,
          codex: true,
        });
      }
      return { snapshot: applyRuntimeMessagingSnapshot(snapshot, messagingStateForReply(runtimeState)) };
    },
  );

  ipcMain.removeHandler(SETTINGS_CREATE_CODEX_AUTH_PROFILE_CHANNEL);
  ipcMain.handle(
    SETTINGS_CREATE_CODEX_AUTH_PROFILE_CHANNEL,
    async (
      _event,
      request: CreateDesktopCodexAuthProfileRequest,
    ): Promise<CreateDesktopCodexAuthProfileResponse> =>
      createCodexAuthProfile(request.profile),
  );

  ipcMain.removeHandler(SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL);
  ipcMain.handle(
    SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL,
    async (
      _event,
      request: StartDesktopCodexAuthProfileLoginRequest,
    ): Promise<StartDesktopCodexAuthProfileLoginResponse> => {
      const profile =
        request.profile.trim() === "" ? "" : normalizeProfileName(request.profile);
      if (request.profile.trim() !== "" && !profile) {
        throw new Error(
          `Codex profile name "${request.profile}" must contain at least one letter or number.`,
        );
      }
      const codexHome = resolveRequiredCodexProfileHome(profile);
      const generation = beginCodexProfileLogin(profile);
      try {
        const command = await resolveCodexCommandForProfileWorkflow(
          service,
        );
        const manager = attachCodexLoginManager(profile, generation);
        if (!manager) {
          return {
            profile,
            codexHome,
            authenticated: false,
            started: false,
            detail: "Codex sign-in was cancelled.",
          };
        }
        const login = await manager.startProfileLogin({
          codexHome,
          command,
          profile,
        });
        if (!isCurrentCodexLogin(profile, generation)) {
          manager.dispose();
          return {
            profile,
            codexHome,
            authenticated: false,
            started: false,
            detail: "Codex sign-in was cancelled.",
          };
        }
        if (!login.started) {
          finishCodexProfileLogin(profile, generation);
        }
        if (login.authenticated && (codexAuthState.isBlocked(codexHome)
          || pendingCodexProviderRecovery.has(codexHome.replace(/\\/g, "/")))) {
          const status = await checkCodexProfileAuthStatus(service, { profile });
          return { ...login, authenticated: status.authenticated, detail: status.detail };
        }
        return login;
      } catch (error) {
        const wasCurrent = isCurrentCodexLogin(profile, generation);
        finishCodexProfileLogin(profile, generation);
        if (!wasCurrent) {
          return {
            profile,
            codexHome,
            authenticated: false,
            started: false,
            detail: "Codex sign-in was cancelled.",
          };
        }
        // The codex-discovery CodexLoginManager rejects when `codex login`
        // exits without emitting a login link (e.g. it printed "Not logged
        // in"). The renderer catches this rejection to surface the failure
        // (CodexAuthProfileSelect), but without this catch it ALSO escapes to
        // Electron's default ipcMain handler logger instead of our structured
        // logging. Log it here with context, then rethrow so the renderer
        // still sees the rejection it relies on.
        settingsIpcLog.warn("codex profile login failed", {
          profile: profile === "" ? "(default)" : profile,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    },
  );

  ipcMain.removeHandler(SETTINGS_CANCEL_CODEX_AUTH_PROFILE_LOGIN_CHANNEL);
  ipcMain.handle(
    SETTINGS_CANCEL_CODEX_AUTH_PROFILE_LOGIN_CHANNEL,
    (
      _event,
      request: { profile: string },
    ): { profile: string; cancelled: boolean } => {
      const rawProfile = typeof request?.profile === "string" ? request.profile : "";
      const profile = rawProfile.trim() === "" ? "" : normalizeProfileName(rawProfile);
      if (rawProfile.trim() !== "" && !profile) {
        throw new Error(
          `Codex profile name "${rawProfile}" must contain at least one letter or number.`,
        );
      }
      const { cancelled } = cancelCodexProfileLogin(profile);
      return { profile, cancelled };
    },
  );

  ipcMain.removeHandler(SETTINGS_CHECK_CODEX_AUTH_PROFILE_STATUS_CHANNEL);
  ipcMain.handle(
    SETTINGS_CHECK_CODEX_AUTH_PROFILE_STATUS_CHANNEL,
    async (
      _event,
      request: CheckDesktopCodexAuthProfileStatusRequest,
    ): Promise<CheckDesktopCodexAuthProfileStatusResponse> => {
      const status = await checkCodexProfileAuthStatus(service, request);
      if (status.authenticated) {
        cancelCodexProfileLogin(status.profile);
      }
      return status;
    },
  );

  ipcMain.removeHandler(SETTINGS_DISCOVER_RECENT_PROJECTS_CHANNEL);
  ipcMain.handle(
    SETTINGS_DISCOVER_RECENT_PROJECTS_CHANNEL,
    async (
      event,
      request: DiscoverRecentProjectsRequest,
    ): Promise<DiscoverRecentProjectsResponse> => {
      const owner = event.sender.id;
      const cancel = (): void => recentProjectDiscoveryRuns.cancel(owner);
      event.sender.once("destroyed", cancel);
      try {
        return await recentProjectDiscoveryRuns.run(
          owner,
          request.part ?? "all",
          async (signal) => await discoverRecentProjectsForOnboarding(service, request, signal),
        );
      } finally {
        event.sender.removeListener("destroyed", cancel);
      }
    },
  );

  ipcMain.removeHandler(SETTINGS_PICK_GH_COMMAND_CHANNEL);
  ipcMain.handle(
    SETTINGS_PICK_GH_COMMAND_CHANNEL,
    async (event): Promise<PickGhCommandResponse> => {
      const window = BrowserWindow.fromWebContents(event.sender)
        ?? BrowserWindow.getFocusedWindow()
        ?? undefined;
      const result = window
        ? await dialog.showOpenDialog(window, {
            properties: ["openFile"],
            title: "Choose gh",
          })
        : await dialog.showOpenDialog({
            properties: ["openFile"],
            title: "Choose gh",
          });
      if (result.canceled || !result.filePaths[0]) {
        return { canceled: true };
      }

      const selectedPath = result.filePaths[0];
      const candidate = await validateGhCommand({
        command: selectedPath,
        env: process.env,
      });
      if (!candidate.executable || !candidate.version) {
        return {
          canceled: false,
          path: selectedPath,
          candidate,
          error:
            candidate.failureReason
            ?? candidate.versionFailureReason
            ?? "Selected file did not respond to gh --version.",
        };
      }

      return {
        canceled: false,
        path: selectedPath,
        candidate,
      };
    },
  );

  ipcMain.removeHandler(SETTINGS_PICK_GLAB_COMMAND_CHANNEL);
  ipcMain.handle(
    SETTINGS_PICK_GLAB_COMMAND_CHANNEL,
    async (event): Promise<PickGhCommandResponse> => {
      const window = BrowserWindow.fromWebContents(event.sender)
        ?? BrowserWindow.getFocusedWindow()
        ?? undefined;
      const result = window
        ? await dialog.showOpenDialog(window, {
            properties: ["openFile"],
            title: "Choose glab",
          })
        : await dialog.showOpenDialog({
            properties: ["openFile"],
            title: "Choose glab",
          });
      if (result.canceled || !result.filePaths[0]) {
        return { canceled: true };
      }

      const selectedPath = result.filePaths[0];
      const candidate = await validateGlabCommand({
        command: selectedPath,
        env: process.env,
      });
      if (!candidate.executable || !candidate.version) {
        return {
          canceled: false,
          path: selectedPath,
          candidate,
          error:
            candidate.failureReason
            ?? candidate.versionFailureReason
            ?? "Selected file did not respond to glab --version.",
        };
      }

      return {
        canceled: false,
        path: selectedPath,
        candidate,
      };
    },
  );

  ipcMain.removeHandler(SETTINGS_PICK_GIT_COMMAND_CHANNEL);
  ipcMain.handle(
    SETTINGS_PICK_GIT_COMMAND_CHANNEL,
    async (event): Promise<PickGitCommandResponse> => {
      const window = BrowserWindow.fromWebContents(event.sender)
        ?? BrowserWindow.getFocusedWindow()
        ?? undefined;
      const result = window
        ? await dialog.showOpenDialog(window, {
            properties: ["openFile"],
            title: "Choose git",
          })
        : await dialog.showOpenDialog({
            properties: ["openFile"],
            title: "Choose git",
          });
      if (result.canceled || !result.filePaths[0]) {
        return { canceled: true };
      }

      const selectedPath = result.filePaths[0];
      const candidate = await validateGitCommand({
        command: selectedPath,
        env: process.env,
      });
      if (!candidate.executable || !candidate.version) {
        return {
          canceled: false,
          path: selectedPath,
          candidate,
          error:
            candidate.failureReason
            ?? candidate.versionFailureReason
            ?? "Selected file did not respond to git --version.",
        };
      }

      return {
        canceled: false,
        path: selectedPath,
        candidate,
      };
    },
  );

  ipcMain.removeHandler(SETTINGS_REFRESH_GIT_DISCOVERY_CHANNEL);
  ipcMain.handle(
    SETTINGS_REFRESH_GIT_DISCOVERY_CHANNEL,
    async (event): Promise<ReadDesktopSettingsResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error(
          "A remote window cannot refresh this machine's Git discovery.",
        );
      }
      const runtimeState = readMessagingRuntimeState();
      const snapshot = await service.refreshGitDiscovery();
      return { snapshot: applyRuntimeMessagingSnapshot(snapshot, messagingStateForReply(runtimeState)) };
    },
  );

  ipcMain.removeHandler(SETTINGS_MANAGED_GIT_ACTION_CHANNEL);
  ipcMain.handle(
    SETTINGS_MANAGED_GIT_ACTION_CHANNEL,
    async (event, request: ManagedGitActionRequest): Promise<ManagedGitActionResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error(
          "A remote window cannot update or manage this machine's Git.",
        );
      }
      const runtimeState = readMessagingRuntimeState();
      const { snapshot, error } = await service.managedGitAction(request);
      return {
        snapshot: applyRuntimeMessagingSnapshot(snapshot, messagingStateForReply(runtimeState)),
        ...(error ? { error } : {}),
      };
    },
  );

  ipcMain.removeHandler(SETTINGS_INSPECT_CODE_SIGNATURES_CHANNEL);
  ipcMain.handle(
    SETTINGS_INSPECT_CODE_SIGNATURES_CHANNEL,
    async (
      _event,
      request: InspectCodeSignaturesRequest,
    ): Promise<InspectCodeSignaturesResponse> => ({
      signatures: await codeSignatureInspector().inspectMany(
        Array.isArray(request?.paths) ? request.paths : [],
      ),
    }),
  );

  ipcMain.removeHandler(SETTINGS_TEST_CREDENTIALS_CHANNEL);
  ipcMain.handle(
    SETTINGS_TEST_CREDENTIALS_CHANNEL,
    async (
      _event,
      request: SettingsCredentialTestRequest,
    ): Promise<SettingsCredentialTestResult> => {
      if (request.kind === "embeddings"
        && (!request.configurationId || request.configurationId !== service.readEmbeddingConfigurationId())) {
        return {
          kind: request.kind,
          status: "failed",
          configurationId: request.configurationId,
          testedAt: Date.now(),
          durationMs: 0,
          errorMessage: "Embedding settings changed. Open the current settings and try again.",
        };
      }
      const tester = getCredentialTester(service);
      return await tester.test(request.kind, isOwnerRunning() ? options?.testEmbeddings : undefined);
    },
  );

  ipcMain.removeHandler(SETTINGS_LINE_RICH_MENU_CHANNEL);
  ipcMain.handle(SETTINGS_LINE_RICH_MENU_CHANNEL, async (_event, request) => {
    const [{ runLineRichMenuSetup }, { default: imagePath }] = await Promise.all([
      import("../../messaging/line-rich-menu-setup"),
      import("@pwragent/messaging-provider-line/rich-menu.png?asset"),
    ]);
    return await runLineRichMenuSetup(service.resolveLineChannelAccessTokenSync(), request, imagePath);
  });

  ipcMain.removeHandler(SETTINGS_LIST_DECISION_MODELS_CHANNEL);
  ipcMain.handle(
    SETTINGS_LIST_DECISION_MODELS_CHANNEL,
    async (_event, request: { provider?: unknown }): Promise<DecisionModelListing> => {
      const provider: DecisionProviderId | undefined = request?.provider === "local" || request?.provider === "jev"
        ? request.provider
        : undefined;
      if (!provider) return { ok: false, detail: "Unknown decision provider." };
      return await listDecisionModels(provider, {
        settings: service.resolveDecisionModelSettings(),
        apiKey: await service.resolveDecisionApiKey(provider),
      });
    },
  );

  ipcMain.removeHandler(SETTINGS_LAST_CREDENTIAL_TEST_CHANNEL);
  ipcMain.handle(
    SETTINGS_LAST_CREDENTIAL_TEST_CHANNEL,
    async (
      _event,
      request: { kind: SettingsCredentialTestKind },
    ): Promise<SettingsCredentialTestResult | undefined> => {
      const tester = getCredentialTester(service);
      const result = tester.lastResult(request.kind) ?? startupCredentialResult(request.kind);
      if (request.kind === "embeddings" && result?.configurationId !== service.readEmbeddingConfigurationId()) return undefined;
      return result;
    },
  );

  ipcMain.removeHandler(SETTINGS_OPEN_SLACK_CREATE_APP_CHANNEL);
  ipcMain.handle(
    SETTINGS_OPEN_SLACK_CREATE_APP_CHANNEL,
    async (
      _event,
      request: SlackCreateAppRequest = {},
    ): Promise<SlackCreateAppResponse> => {
      const slackProvider = await import("@pwragent/messaging-provider-slack");
      let appName: string | undefined;
      if (request.appName !== undefined) {
        const normalized = slackProvider.normalizeSlackAppName(request.appName);
        if (!normalized.ok) throw new Error(normalized.error);
        appName = normalized.appName;
      }
      const prepared = slackProvider.buildSlackCreateAppUrl({
        manifest: slackProvider.buildOfficialSlackAppManifest({ appName }),
      });
      const url = request.mode === "update"
        ? slackProvider.SLACK_APP_MANAGEMENT_URL
        : prepared.url;
      const shouldOpen = request.open !== false;
      let opened = false;
      if (shouldOpen) {
        if (!isSafeExternalOpenUrl(url)) {
          throw new Error("Refused to open an unsafe Slack app URL.");
        }
        await openExternal(url);
        opened = true;
      }
      return {
        url,
        oversized: prepared.oversized,
        manifestJson: prepared.manifestJson,
        opened,
      };
    },
  );

  ipcMain.removeHandler(SETTINGS_OPEN_SLACK_APP_SETTINGS_CHANNEL);
  ipcMain.handle(
    SETTINGS_OPEN_SLACK_APP_SETTINGS_CHANNEL,
    async (): Promise<OpenSlackAppSettingsResponse> => {
      const slackProvider = await import("@pwragent/messaging-provider-slack");
      // The token stays in main; only the app ID it carries reaches the URL.
      const target = slackProvider.buildSlackAppSettingsUrl(
        service.resolveSlackAppTokenSync(),
      );
      if (!isSafeExternalOpenUrl(target.url)) {
        throw new Error("Refused to open an unsafe Slack app URL.");
      }
      await openExternal(target.url);
      return target;
    },
  );
  ipcMain.removeHandler(SETTINGS_OPEN_SLACK_APP_MESSAGES_CHANNEL);
  ipcMain.handle(
    SETTINGS_OPEN_SLACK_APP_MESSAGES_CHANNEL,
    async (): Promise<OpenSlackAppMessagesResponse> => {
      const slackProvider = await import("@pwragent/messaging-provider-slack");
      // Tokens stay in main; only the IDs they lead to reach the URL.
      const appId = slackProvider.slackAppIdFromAppToken(
        service.resolveSlackAppTokenSync(),
      );
      if (!appId) {
        throw new Error(
          "Save the App-Level Token first. PwrAgent reads your app's ID from it.",
        );
      }
      const botToken = service.resolveSlackBotTokenSync();
      const teamId = botToken
        ? await slackProvider.readSlackTeamId(botToken)
        : undefined;
      // The desktop app opens straight on the Messages tab. Without one, the
      // browser gets Slack's redirect, which lands on the same conversation.
      const appLink = slackProvider.buildSlackAppDeepLink({ appId, teamId });
      if (appLink && isSlackAppDeepLink(appLink) && hasProtocolHandler(appLink)) {
        try {
          await openExternal(appLink);
          return { url: appLink, workspaceKnown: true, desktopApp: true };
        } catch (error) {
          settingsIpcLog.warn("slack desktop app link failed; opening the browser", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const url = slackProvider.buildSlackAppMessagesUrl({ appId, teamId });
      if (!isSafeExternalOpenUrl(url)) {
        throw new Error("Refused to open an unsafe Slack URL.");
      }
      await openExternal(url);
      return {
        url,
        workspaceKnown: new URL(url).searchParams.has("team"),
        desktopApp: false,
      };
    },
  );

  ipcMain.removeHandler(SETTINGS_LIST_DISCORD_THREAD_PERMISSION_CHANNELS_CHANNEL);
  ipcMain.handle(
    SETTINGS_LIST_DISCORD_THREAD_PERMISSION_CHANNELS_CHANNEL,
    async (
      _event,
      request: ListDiscordThreadPermissionChannelsRequest,
    ): Promise<ListDiscordThreadPermissionChannelsResponse> => {
      const config = await loadDesktopMessagingConfigFromSettings(
        service,
        process.env,
      );
      const discordProvider = await import("@pwragent/messaging-provider-discord");
      return await discordProvider.listDiscordThreadPermissionChannels({
        botToken: config.discord?.botToken ?? "",
        guildId: request.guildId,
      });
    },
  );

  ipcMain.removeHandler(SETTINGS_INSPECT_DISCORD_THREAD_PERMISSIONS_CHANNEL);
  ipcMain.handle(
    SETTINGS_INSPECT_DISCORD_THREAD_PERMISSIONS_CHANNEL,
    async (
      _event,
      request: InspectDiscordThreadPermissionsRequest,
    ): Promise<InspectDiscordThreadPermissionsResponse> => {
      const config = await loadDesktopMessagingConfigFromSettings(
        service,
        process.env,
      );
      const discordProvider = await import("@pwragent/messaging-provider-discord");
      return await discordProvider.inspectDiscordThreadPermissions({
        botToken: config.discord?.botToken ?? "",
        channelId: request.channelId,
        guildId: request.guildId,
      });
    },
  );

  ipcMain.removeHandler(SETTINGS_OPEN_DISCORD_THREAD_PERMISSION_CHANNEL);
  ipcMain.handle(
    SETTINGS_OPEN_DISCORD_THREAD_PERMISSION_CHANNEL,
    async (
      _event,
      request: OpenDiscordThreadPermissionRequest = {},
    ): Promise<OpenDiscordThreadPermissionResponse> => {
      const config = await loadDesktopMessagingConfigFromSettings(
        service,
        process.env,
      );
      const discordProvider = await import("@pwragent/messaging-provider-discord");
      const applicationId = config.discord?.applicationId
        ?? await discordProvider.discoverDiscordApplicationId({
          botToken: config.discord?.botToken ?? "",
        });
      const url = discordProvider.buildDiscordThreadPermissionRequestUrl({
        applicationId,
        ...(request.guildId ? { guildId: request.guildId } : {}),
      });
      const shouldOpen = request.open !== false;
      let opened = false;
      if (shouldOpen) {
        if (!isSafeExternalOpenUrl(url)) {
          throw new Error("Refused to open an unsafe Discord permission URL.");
        }
        await openExternal(url);
        opened = true;
      }
      return { opened, url };
    },
  );

  ipcMain.removeHandler(SETTINGS_RESOLVE_MESSAGING_CONTACT_CHANNEL);
  ipcMain.handle(
    SETTINGS_RESOLVE_MESSAGING_CONTACT_CHANNEL,
    async (
      _event,
      request: DesktopMessagingContactLookupRequest,
    ): Promise<DesktopMessagingContactLookupResponse> =>
      await resolveMessagingContact(service, request),
  );

  ipcMain.removeHandler(ONBOARDING_COMPLETE_CODEX_BOOTSTRAP_CHANNEL);
  ipcMain.handle(
    ONBOARDING_COMPLETE_CODEX_BOOTSTRAP_CHANNEL,
    async (
      _event,
      request?: CompleteOnboardingCodexBootstrapRequest,
    ): Promise<CompleteOnboardingCodexBootstrapResponse> => {
      const runtimeState = readMessagingRuntimeState();
      // Persist the wizard signal idempotently. The patch writer
      // skips the file write entirely when both values already match
      // what's on disk.
      await trackSettingsWrite(service.writeConfigPatchTargeted({
        onboarding: {
          completed: true,
          completedSource: "wizard",
        },
      }));
      const snapshot = await service.readSettingsProjection();
      if (isOwnerRunning()) {
        await options?.onConfigPatchWritten?.({ onboarding: { completed: true, completedSource: "wizard" } });
      }

      const shouldConnect = request?.connect !== false && isOwnerRunning();
      if (shouldConnect) {
        // Same one-time discovery the startup path would have done. This is
        // an explicit setup action, so it may initialize Codex after the
        // bootstrap profile has graduated. Keep it off the wizard response.
        const registry = getDesktopBackendRegistry();
        const permit = issueProviderDiscoveryPermit("setup-user-action");
        void registry
          .listThreads({ callerReason: "onboarding-bootstrap" })
          .then(async () => {
            if (!isOwnerRunning()) return;
            await registry.listBackends(
              { includeUnavailable: true, refreshModels: true },
              permit,
            );
          })
          .catch((error) => {
            settingsIpcLog.warn(
              "onboarding bootstrap thread-list prefetch failed",
              {
                error: error instanceof Error ? error.message : String(error),
              },
            );
          });
      }

      return {
        snapshot: applyRuntimeMessagingSnapshot(snapshot, messagingStateForReply(runtimeState)),
        connectInitiated: shouldConnect,
      };
    },
  );
}

export async function disposeSettingsIpcHandlers(): Promise<void> {
  disposeAntigravitySetup?.();
  disposeAntigravitySetup = undefined;
  disposeGrokSetup?.();
  disposeGrokSetup = undefined;
  disposeOpenCodeSetup?.();
  disposeOpenCodeSetup = undefined;
  disposeAllCodexLoginManagers();
  pendingCodexProviderRecovery.clear();
  recentAcpRefreshes.clear();
  providerCatalogRefresh?.dispose();
  providerCatalogRefresh = undefined;
  ipcMain.removeHandler(ACP_AGENTS_LIST_CHANNEL);
  ipcMain.removeHandler(PROVIDER_CATALOG_REFRESH_START_CHANNEL);
  ipcMain.removeHandler(PROVIDER_CATALOG_REFRESH_CANCEL_CHANNEL);
  ipcMain.removeHandler(PROVIDER_CATALOG_REFRESH_READ_CHANNEL);
  ipcMain.removeHandler(ACP_AGENT_UPDATE_ACKNOWLEDGE_CHANNEL);
  ipcMain.removeHandler(TOKEN_MISER_READ_USAGE_CHANNEL);
  ipcMain.removeHandler(SETTINGS_DISCOVER_GITHUB_ENTERPRISE_CHANNEL);
  ipcMain.removeHandler(SETTINGS_DISCOVER_FORGE_HOSTS_CHANNEL);
  ipcMain.removeHandler(SETTINGS_MANAGED_EMBEDDINGS_CHANNEL);
  ipcMain.removeHandler(SETTINGS_READ_CHANNEL);
  ipcMain.removeHandler(SETTINGS_READ_BOOTSTRAP_CHANNEL);
  ipcMain.removeHandler(SETTINGS_READ_MESSAGING_CHANNEL);
  ipcMain.removeHandler(SETTINGS_READ_FULL_ACCESS_POLICY_CHANNEL);
  ipcMain.removeHandler(SETTINGS_WRITE_CONFIG_CHANNEL);
  ipcMain.removeHandler(SETTINGS_REPLACE_SECRET_CHANNEL);
  ipcMain.removeHandler(SETTINGS_CLEAR_SECRET_CHANNEL);
  ipcMain.removeHandler(SETTINGS_API_KEY_CREATE_CHANNEL);
  ipcMain.removeHandler(SETTINGS_API_KEY_UPDATE_CHANNEL);
  ipcMain.removeHandler(SETTINGS_API_KEY_ROTATE_CHANNEL);
  ipcMain.removeHandler(SETTINGS_API_KEY_DELETE_CHANNEL);
  ipcMain.removeHandler(SETTINGS_API_KEY_PROMOTE_LEGACY_CHANNEL);
  ipcMain.removeHandler(SETTINGS_API_KEY_TEST_CHANNEL);
  ipcMain.removeHandler(SETTINGS_SET_CODEX_MODEL_PROVIDER_KEY_CHANNEL);
  ipcMain.removeHandler(SETTINGS_TEST_CODEX_MODEL_PROVIDER_CHANNEL);
  ipcMain.removeHandler(SETTINGS_REFRESH_CODEX_MODEL_PROVIDER_CATALOGS_CHANNEL);
  ipcMain.removeHandler(SETTINGS_SCAN_CODEX_MODEL_PROVIDER_IMPORTS_CHANNEL);
  ipcMain.removeHandler(SETTINGS_READ_MANAGED_CODEX_TRACK_TAGS_CHANNEL);
  ipcMain.removeHandler(SETTINGS_REFRESH_CODEX_DISCOVERY_CHANNEL);
  ipcMain.removeHandler(SETTINGS_CREATE_CODEX_AUTH_PROFILE_CHANNEL);
  ipcMain.removeHandler(SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL);
  ipcMain.removeHandler(SETTINGS_CANCEL_CODEX_AUTH_PROFILE_LOGIN_CHANNEL);
  ipcMain.removeHandler(SETTINGS_CHECK_CODEX_AUTH_PROFILE_STATUS_CHANNEL);
  ipcMain.removeHandler(SETTINGS_DISCOVER_RECENT_PROJECTS_CHANNEL);
  ipcMain.removeHandler(SETTINGS_PICK_GLAB_COMMAND_CHANNEL);
  ipcMain.removeHandler(SETTINGS_PICK_GH_COMMAND_CHANNEL);
  ipcMain.removeHandler(SETTINGS_PICK_GIT_COMMAND_CHANNEL);
  ipcMain.removeHandler(SETTINGS_REFRESH_GIT_DISCOVERY_CHANNEL);
  ipcMain.removeHandler(SETTINGS_INSPECT_CODE_SIGNATURES_CHANNEL);
  ipcMain.removeHandler(SETTINGS_TEST_CREDENTIALS_CHANNEL);
  ipcMain.removeHandler(SETTINGS_LINE_RICH_MENU_CHANNEL);
  ipcMain.removeHandler(SETTINGS_LIST_DECISION_MODELS_CHANNEL);
  ipcMain.removeHandler(SETTINGS_LAST_CREDENTIAL_TEST_CHANNEL);
  ipcMain.removeHandler(SETTINGS_OPEN_SLACK_CREATE_APP_CHANNEL);
  ipcMain.removeHandler(SETTINGS_OPEN_SLACK_APP_SETTINGS_CHANNEL);
  ipcMain.removeHandler(SETTINGS_OPEN_SLACK_APP_MESSAGES_CHANNEL);
  ipcMain.removeHandler(SETTINGS_LIST_DISCORD_THREAD_PERMISSION_CHANNELS_CHANNEL);
  ipcMain.removeHandler(SETTINGS_INSPECT_DISCORD_THREAD_PERMISSIONS_CHANNEL);
  ipcMain.removeHandler(SETTINGS_OPEN_DISCORD_THREAD_PERMISSION_CHANNEL);
  ipcMain.removeHandler(SETTINGS_RESOLVE_MESSAGING_CONTACT_CHANNEL);
  ipcMain.removeHandler(ONBOARDING_COMPLETE_CODEX_BOOTSTRAP_CHANNEL);
  ipcMain.removeHandler(SETTINGS_RECEIVING_FOLDER_CHANNEL);
  ipcMain.removeHandler(SETTINGS_WORKTREE_FOLDER_CHECK_CHANNEL);
  ipcMain.removeHandler(MANAGED_RUNTIME_PROGRESS_READ_CHANNEL);
  ipcMain.removeHandler(SETTINGS_MANAGED_GIT_ACTION_CHANNEL);
  disposeCredentialTester();
  // Graduation waits here before closing the admitting profile's stores.
  await Promise.allSettled(pendingSettingsWrites);
}
