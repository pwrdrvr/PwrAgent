import { acpTurnError } from "../acp/acp-turn-error";
import type { ScheduleView } from "../acp/antigravity-schedules";
import { isGrokWakePrompt } from "../acp/grok-native-turn";
import { readAcpClientInfo } from "../acp/acp-client-info";
import {
  AntigravityTranscriptFallbackError,
  type AntigravityTranscriptView,
  loadAntigravitySnapshot,
  readAntigravityWorker,
} from "../acp/antigravity-subagent-transcript";
import {
  AntigravitySeparateThreadError,
  readAntigravitySubAgentTranscript,
} from "../acp/antigravity-subagent-brain-transcript";
import { buildAgentToolStdioServer } from "../agent-tools/agent-tool-mcp-stdio";
import { applicationHost as app } from "../owner-host";
import { ACP_LIVE_HANDOFF_UNSUPPORTED_ERROR, acpSessionHasConversationHistory, projectAcpSessionThread } from "@pwragent/owner-core/acp-thread-projection";
import { replayTail, type TailRequest, type TailResult } from "@pwragent/owner-core/history-tail";
import {
  createAcpAgentStorage,
  createAcpSessionStorage,
} from "../storage/desktop-runtime-storage";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { sameAcpVisibleHistory } from "../acp/acp-history-parity";
import { pathToFileURL } from "node:url";
import { filterAllowedCapturedShellEnvironment } from "@pwragent/owner-core/agent-setup-variables";
import { PerKeyAsyncLock } from "../util/per-key-async-lock";
import { stripParentPwrAgentDevAndElectronEnv } from "../child-process-env";
import { resolveHostSpawnEnv } from "../host-spawn-env";
import {
  acpRuntimeModeSelector,
  findAcpPermissionModeConfigOption,
} from "@pwragent/shared/acp-permission-mode";
import {
  type AcpBackendId,
  type AppServerBackendKind,
  type AppServerNotification,
  type AppServerPendingRequestNotification,
  type AppServerThreadImagePart,
  type AppServerThreadMessageEntry,
  type AppServerThreadMessagePart,
  type AppServerThreadReplay,
  type AppServerThreadStatus,
  type AppServerThreadSummary,
  type AppServerThreadTurnMetadata,
  type AppServerTurnInputItem,
  type ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import { type AgentEvent } from "@pwragent/shared/contracts/agent";
import {
  type BackendAcpSessionRuntimeState,
  type AcpAgentPreference,
  type BackendAcpRuntimeCapabilities,
  type BackendCapabilities,
  type BackendLaunchpadOptions,
  type BackendModelOption,
  type BackendSummary,
  type OpenCodeModelProviderCatalogState,
  type OpenCodeSkippedVaultKey,
} from "@pwragent/shared/contracts/backend";
import {
  type UsageLimitObservation,
  usageLimitProviderForBackend,
} from "@pwragent/shared/contracts/usage-activity";
import { isAcpBackendId } from "@pwragent/shared/contracts/navigation";
import {
  formatOpenCodeProviderLabel,
  openCodeProviderIdOfModel,
} from "@pwragent/shared/provider-picker";
import { subAgentActivityChanges } from "@pwragent/shared/sub-agent-activity-lines";
import type { AcpAgentStorage } from "@pwragent/owner-core/acp-storage";
import { isBannedAcpRegistryId } from "../acp/acp-agent-allowlist";
import {
  acpAgentCapabilitiesForRegistryId,
  hasGrokPermissionModeConfigOption,
  hasUnsupportedGrokModeCatalog,
  isAntigravitySteerableVersion,
  isSupportedGrokCliVersion,
  type AcpAgentCapabilities,
  usesManagedAcpConnectionGateway,
} from "../acp/acp-agent-capabilities";
import {
  AcpAgentClient,
  AcpSessionTransferBusyError,
  mergeMcpServerRegistrations,
  type AcpClientReplayRevision,
  type AcpJsonRpcTransport,
  type AcpMcpServerRegistration,
  type AcpPromptContentBlock,
} from "../acp/acp-client";
import type { AcpProviderStatus } from "../acp/acp-provider-status";
import { getAntigravityBillingDetector } from "../acp/antigravity-billing-singleton.js";
import { readAntigravityUsage } from "../acp/antigravity-usage.js";
import { withAntigravityUsageCooldown } from "../acp/antigravity-usage-cooldown.js";
import { pwragentToolSkipsAgentApproval } from "./acp-host-tool-approval";
import { CALL_PWRAGENT_TOOL, readPwrAgentCallTarget } from "../agent-tools/antigravity-mcp-catalog";
import { PlanLimitStore } from "./plan-limit-store";
import { antigravityModelPool, quotaDeadlineForPool } from "@pwragent/shared/acp-quota";
import { AcpQuotaHolds, acpQuotaDelayMs, antigravityLimitPool, recoveredAntigravityQuotaPools, type AcpPromptQuotaObserver, type AcpQuotaHoldStorage } from "../acp/acp-quota-holds";
import { ThreadTurnQueueDispatchDeferred } from "@pwragent/owner-core/thread-turn-queue";
import {
  MAX_TURN_INPUT_ATTACHMENT_BYTES,
  stageLocalTurnInputAttachment,
  stageTurnInputAttachment,
} from "./turn-input-attachment-files";
import { isThreadAssetPath, type ThreadAssetOwner } from "./thread-assets";
import { toTranscriptImageProtocolUrl } from "../transcript-images";
import type {
  AgentToolMcpServerLike,
} from "../agent-tools/agent-tool-mcp-server.js";
import { discoverLocalAcpAgentRecords } from "../acp/acp-instance-discovery";
import { resolveE2eAcpDiscoveryOptions } from "../acp/acp-e2e-discovery";
import type { AcpLaunchDescriptor } from "../acp/acp-launch-descriptor";
import { isManagedAntigravityCommand, MANAGED_ANTIGRAVITY_ENV } from "../acp/antigravity-managed-runtime";
import { resolveAntigravityCommandPath, supportsAntigravityWorkspacePool } from "../acp/antigravity-runtime-retention";
import type { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import {
  assertProviderDiscoveryPermit,
  type ProviderDiscoveryPermit,
} from "../settings/provider-discovery-permit";
import {
  acpProviderCommandOverrideFromSnapshot,
  acpProviderEnabledFromSnapshot,
  providerProjectionForRegistryId,
} from "../settings/config-store/provider-runtime-config";
import {
  AcpLiveToolUpdateResolver,
  AcpModelRetryTracker,
  acpContextWindowFill,
  acpContextWindowNotification,
  acpLiveUpdateNotifications,
  acpToolUpdateNotifications,
  acpUsageNotification,
  readAcpContextTokens,
} from "../acp/acp-live-notifications";
import {
  AcpSubAgentTracker,
  isAcpSubAgentRelevantUpdate,
  isTerminalStatus,
  type AcpSubAgentCard,
} from "../acp/acp-subagents";
import {
  foldAcpTurnUsage,
  readAcpSelectedModel,
  readAcpUsageEnvelope,
  type AcpTokenUsage,
} from "../acp/acp-usage.js";
import {
  AntigravityBrainTranscriptReader,
  analyzeAntigravityRolloutRecords,
  isCompleteLegacyAntigravityRollout,
} from "../acp/antigravity-brain-transcript";
import {
  AcpRolloutStore,
  type AcpRolloutOverlayCut,
  type AcpRolloutRecord,
  isPwrAgentSyntheticAcpUpdate,
  usesAntigravityProviderHistory,
} from "../acp/acp-rollout-store";
import {
  ACP_SYNTHETIC_ARCHIVE_POSITIONS,
  ACP_WORKSPACE_HANDOFF_RECORD,
  acpWorkspaceHistory,
  addAcpSyntheticArchivePositions,
  archivedAcpSyntheticPositions,
  mergeAcpSyntheticHistory,
  prependAcpWorkspaceHistory,
} from "../acp/acp-workspace-history";
import type { AcpInstalledAgentRecord, AcpRegistrySnapshot } from "../acp/acp-registry-types";
import {
  acpRuntimeSupportsHttpMcp,
  acpRuntimeSupportsLogout,
  acpRuntimeSupportsProviders,
  acpRuntimeSupportsSessionDelete,
  acpRuntimeSupportsSessionFork,
  acpRuntimeSupportsSessionHistoryReplay,
  acpRuntimeSupportsSessionLoad,
  acpRuntimeSupportsSessionResume,
} from "../acp/acp-runtime-capabilities";
import {
  acpSessionExecutionMode,
  type AcpSessionInventoryGroup,
  type AcpSessionMetadata,
  type AcpSessionStorage,
} from "@pwragent/owner-core/acp-storage";
import {
  AcpSessionReplayNormalizer,
  acpSessionReplayNormalizerOptions,
  inferAcpReplayTurns,
  isAcpResponseCompletedUpdateKind,
  loadAcpReplayKit,
  readAcpContentText,
  type AcpReplayKit,
} from "../acp/acp-session-normalizer";
import {
  AcpStdioJsonRpcTransport,
  buildAcpChildProcessEnv,
  type AcpStdioJsonRpcTransportOptions,
  type AntigravityTokenMiserHookConfig,
  type OpenCodeTokenMiserHookConfig,
} from "../acp/acp-stdio-transport";
import { wholeProviderEnvOverlay, type ProviderEnvOverlayResolution } from "../settings/provider-env-overlay-resolver";
import { mergeProviderCustomModels, type ProviderCustomModel } from "@pwragent/shared/provider-env-overlays";
import type { OpenCodeConfigDocument, OpenCodeRuntimeConfig } from "../acp/opencode-provider-config";
import {
  ACP_UNSENT_IMAGE_PLACEHOLDER,
  acpImageInputUnviewable,
  formatAcpLocalImageLine,
  formatAcpUnviewableImageNotice,
  openCodeModelContextWindow,
  resolveAcpImageInput,
  withOpenCodeModelImageSupport,
  type AcpImageInput,
} from "../acp/acp-image-input";
import { canonicalOutpostPath } from "../headless/outpost-codex-sandbox";
import type { OwnerRuntimePolicy } from "../owner-runtime-policy";
import {
  runAcpEphemeralPrompt,
  type AcpEphemeralPromptRequest,
  type AcpEphemeralPromptResult,
} from "../acp/acp-ephemeral-prompt";
import {
  hasObsoleteGrokMissingPermissionModeError,
  hasSupportedCachedGrokCapabilities,
  installedAcpRecordActionRequiredMessage,
  recordWithSessionRuntimeCapabilities,
  retainAntigravityModelCatalog,
  retainedAcpDiscoveryErrorAfterMerge,
  retainedManagedAntigravityCatalog,
  shouldProbeAcpCapabilitiesAfterRuntimeChange,
  withAntigravityModelCatalog,
} from "../acp/acp-capability-freshness";
import {
  ensureAcpRuntimeDiscoveryWorkspace,
  refreshAcpRuntimeCapabilities,
} from "../acp/acp-capability-probe";
import { acpDiscoveryActionRequiredMessage } from "../acp/acp-discovery-error";
import { acpAgentLaunchIdentity } from "../acp/acp-launch-descriptor";
import { ACP_LOCAL_AGENT_STRATEGIES } from "../acp/acp-local-strategies";
import {
  checkGrokCliUpdate,
  grokUpdateChecksDisabled,
  isPwrAgentOwnedGrokRuntime,
  preserveGrokUpdateAcknowledgement,
  shouldCheckGrokCliUpdate,
} from "../acp/grok-cli-update";
import { getMainLogger } from "../log";
import {
  acpReplayDiagnostics,
  currentAcpReplayReadScope,
  withAcpReplayReadScope,
  type AcpReplayPassiveOutcome,
  type AcpReplayProjectionMode,
  type AcpReplayWakeDisposition,
} from "../diagnostics/acp-replay-diagnostics";
import { isAgentToolAdvertisedLocally, localMemberRole } from "../member-containment";
import {
  getAppStateMode,
  isAppStateInitialized,
} from "../storage/desktop-runtime-storage";
import {
  resolveActiveProfilePath,
  resolveBootstrapProfilePath,
} from "../profile";
import type { ProtocolCaptureStore } from "../testing/capture-store";
import { createProtocolCaptureFromEnv } from "../testing/protocol-capture";
import {
  createCompositeJsonRpcObserver,
  createProtocolLogObserverFromEnv,
} from "./protocol-log-observer";

export type { AcpSessionMetadata };

export { ACP_LIVE_HANDOFF_UNSUPPORTED_ERROR, acpSessionHasConversationHistory };

const acpBackendAdapterLog = getMainLogger("pwragent:acp-backend-adapter");
/** How long a failed OpenCode config resolve waits before the model picker tries again. */
const OPENCODE_CONFIG_RETRY_MS = 60_000;
const ACP_PROVIDER_STATUS_CACHE_TTL_MS = 60_000;
const ANTIGRAVITY_CATALOG_REPROBE_INTERVAL_MS = 5 * 60_000;
const ANTIGRAVITY_CATALOG_REPROBE_TIMEOUT_MS = 2 * 60_000;
const ACP_CLOSE_TIMEOUT_MS = 5_000;
const ANTIGRAVITY_FULL_ACCESS_FLAG = "--dangerously-skip-permissions";
const ANTIGRAVITY_FULL_ACCESS_SLOT = "antigravity-full-access";
const GROK_PERMISSION_MODE_FLAG = "--permission-mode";
const GROK_ALWAYS_APPROVE_FLAG = "--always-approve";
const GROK_AUTO_ACCESS_SLOT = "grok-auto";
const GROK_FULL_ACCESS_SLOT = "grok-full-access";
const OPENCODE_AUTO_ACCESS_SLOT = "opencode-auto";
const OPENCODE_FULL_ACCESS_SLOT = "opencode-full-access";
type AcpClientSlot =
  | AcpBackendId
  | typeof ANTIGRAVITY_FULL_ACCESS_SLOT
  | typeof GROK_AUTO_ACCESS_SLOT
  | typeof GROK_FULL_ACCESS_SLOT
  | typeof OPENCODE_AUTO_ACCESS_SLOT
  | typeof OPENCODE_FULL_ACCESS_SLOT;

/** A transcript read at least this slow logs where its time went. */
const SLOW_ACP_REPLAY_READ_MS = 250;
const MAX_CACHED_PROJECTED_REPLAYS = 16;

type PassiveTail = {
  source?: Awaited<ReturnType<AcpRolloutStore["passiveSource"]>>;
  headItems?: number;
  usedRollout?: boolean;
};

type CachedProjectedReplay = {
  clientInstanceId: number;
  ownerId: number;
  sessionGeneration: number;
  normalizerRevision: number;
  cancelDelivered: boolean;
  cwd: string | undefined;
  executionMode: ThreadExecutionMode;
  hidden: boolean;
  archivedAt: number | undefined;
  workspaceAgentSessionId: string | undefined;
  sessionStatus: AcpSessionMetadata["status"];
  overlayCut: string;
  rawEntriesRef: AppServerThreadReplay["entries"];
  rawMessagesRef: AppServerThreadReplay["messages"];
  rawThreadStatus: AppServerThreadReplay["threadStatus"];
  rawContextWindow: AppServerThreadReplay["contextWindow"];
  rawLastUserMessage: AppServerThreadReplay["lastUserMessage"];
  rawLastAssistantMessage: AppServerThreadReplay["lastAssistantMessage"];
  projected: AppServerThreadReplay;
};

type AcpReplayReadObservation = {
  route: "passive-tail" | "full-read";
  allowProviderWake: boolean;
  wakeDisposition: AcpReplayWakeDisposition;
  source: string;
  ownerId?: number;
  sessionGeneration?: number;
  normalizerRevision?: number;
  cancelDelivered?: boolean;
  overlayCut: string;
  overlayCount: number;
  projectionMode: AcpReplayProjectionMode;
  projectionReused: boolean;
  projectionElapsedMs: number;
  projectionVisits: number;
  entries: number;
  messages: number;
  passiveOutcome?: AcpReplayPassiveOutcome;
};

type AcpReplayReadTiming = {
  startedAt: number;
  /** Waiting behind another operation on this Antigravity or Grok session. */
  lockWaitMs?: number;
  /** Selecting, starting, or claiming the process that owns the session. */
  clientMs?: number;
  /** Waiting for a load another caller had already started. */
  loadWaitMs?: number;
};

function usesMultiSlotAccess(backend: AcpBackendId, runtimePolicy?: OwnerRuntimePolicy): boolean {
  return backend === "acp:antigravity"
    || backend === "acp:grok"
    || (backend === "acp:opencode" && runtimePolicy !== undefined);
}

function multiSlotOwnerKey(backend: AcpBackendId, sessionId: string): string {
  return `${backend}:${sessionId}`;
}

function acpClientSlot(backend: AcpBackendId, mode: ThreadExecutionMode, runtimePolicy?: OwnerRuntimePolicy): AcpClientSlot {
  if (backend === "acp:antigravity" && mode === "full-access") {
    return ANTIGRAVITY_FULL_ACCESS_SLOT;
  }
  if (backend === "acp:grok") {
    if (mode === "auto") return GROK_AUTO_ACCESS_SLOT;
    if (mode === "full-access") return GROK_FULL_ACCESS_SLOT;
  }
  if (backend === "acp:opencode" && runtimePolicy) {
    if (mode === "auto") return OPENCODE_AUTO_ACCESS_SLOT;
    if (mode === "full-access") return OPENCODE_FULL_ACCESS_SLOT;
  }
  return backend;
}

function backendForClientSlot(slot: AcpClientSlot): AcpBackendId {
  if (slot === ANTIGRAVITY_FULL_ACCESS_SLOT) return "acp:antigravity";
  if (slot === GROK_AUTO_ACCESS_SLOT || slot === GROK_FULL_ACCESS_SLOT) return "acp:grok";
  if (slot === OPENCODE_AUTO_ACCESS_SLOT || slot === OPENCODE_FULL_ACCESS_SLOT) return "acp:opencode";
  return slot;
}

const openCodeOutpostProcessModes = new WeakMap<AcpInstalledAgentRecord, ThreadExecutionMode>();
const installedAgentBaseLaunchIdentities = new WeakMap<AcpInstalledAgentRecord, string>();

function installedAgentLaunchIdentity(agent: AcpInstalledAgentRecord): string {
  return installedAgentBaseLaunchIdentities.get(agent) ?? acpAgentLaunchIdentity(agent);
}

function preserveInstalledAgentLaunchIdentity(
  source: AcpInstalledAgentRecord,
  derived: AcpInstalledAgentRecord,
): AcpInstalledAgentRecord {
  if (derived !== source) {
    installedAgentBaseLaunchIdentities.set(derived, installedAgentLaunchIdentity(source));
  }
  return derived;
}

function withOpenCodeOutpostAccess(
  agent: AcpInstalledAgentRecord,
  mode: ThreadExecutionMode,
): AcpInstalledAgentRecord {
  const copy = preserveInstalledAgentLaunchIdentity(agent, { ...agent });
  openCodeOutpostProcessModes.set(copy, mode);
  return copy;
}

function withAntigravityAccess(agent: AcpInstalledAgentRecord, mode: ThreadExecutionMode): AcpInstalledAgentRecord {
  const descriptor = agent.launchDescriptor;
  if (agent.backendId !== "acp:antigravity" || !descriptor) return agent;
  const args = descriptor.args.filter((arg) => arg !== ANTIGRAVITY_FULL_ACCESS_FLAG
    && !arg.startsWith(`${ANTIGRAVITY_FULL_ACCESS_FLAG}=`));
  if (mode === "full-access") args.push(ANTIGRAVITY_FULL_ACCESS_FLAG);
  return preserveInstalledAgentLaunchIdentity(agent, {
    ...agent,
    launchDescriptor: { ...descriptor, args },
  });
}

export function withGrokAccess(
  agent: AcpInstalledAgentRecord,
  mode: ThreadExecutionMode,
): AcpInstalledAgentRecord {
  const descriptor = agent.launchDescriptor;
  if (agent.backendId !== "acp:grok" || !descriptor) return agent;
  const cleaned: string[] = [];
  for (let index = 0; index < descriptor.args.length; index += 1) {
    const arg = descriptor.args[index]!;
    if (arg === GROK_ALWAYS_APPROVE_FLAG) continue;
    if (arg === GROK_PERMISSION_MODE_FLAG) {
      index += 1;
      continue;
    }
    if (arg.startsWith(`${GROK_PERMISSION_MODE_FLAG}=`)) continue;
    cleaned.push(arg);
  }
  const agentIndex = cleaned.indexOf("agent");
  const args = mode === "full-access"
    ? agentIndex >= 0
      ? [...cleaned.slice(0, agentIndex + 1), GROK_ALWAYS_APPROVE_FLAG, ...cleaned.slice(agentIndex + 1)]
      : [GROK_ALWAYS_APPROVE_FLAG, ...cleaned]
    : [GROK_PERMISSION_MODE_FLAG, mode === "auto" ? "auto" : "default", ...cleaned];
  return preserveInstalledAgentLaunchIdentity(agent, {
    ...agent,
    launchDescriptor: { ...descriptor, args },
  });
}

export function grokExecutionModeFromArgs(args: readonly string[]): ThreadExecutionMode {
  if (args.includes(GROK_ALWAYS_APPROVE_FLAG)) return "full-access";
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === GROK_PERMISSION_MODE_FLAG) {
      const value = args[index + 1];
      if (value === "auto") return "auto";
      if (value === "bypassPermissions") return "full-access";
      return "default";
    }
    if (arg.startsWith(`${GROK_PERMISSION_MODE_FLAG}=`)) {
      const value = arg.slice(GROK_PERMISSION_MODE_FLAG.length + 1);
      if (value === "auto") return "auto";
      if (value === "bypassPermissions") return "full-access";
      return "default";
    }
  }
  return "default";
}

function withAcpProcessAccess(
  agent: AcpInstalledAgentRecord,
  mode: ThreadExecutionMode,
  runtimePolicy?: OwnerRuntimePolicy,
): AcpInstalledAgentRecord {
  if (agent.backendId === "acp:antigravity") return withAntigravityAccess(agent, mode);
  if (agent.backendId === "acp:grok") return withGrokAccess(agent, mode);
  if (agent.backendId === "acp:opencode" && runtimePolicy) return withOpenCodeOutpostAccess(agent, mode);
  return agent;
}

export type AcpRuntimeClient = Pick<
  AcpAgentClient,
  | "cancelSession"
  | "dispose"
  | "ensureSession"
  | "initialize"
  | "loadSession"
  | "readReplay"
  | "refreshSession"
  | "startSession"
> & {
  startPrompt(
    params: Parameters<AcpAgentClient["startPrompt"]>[0],
  ): ReturnType<AcpAgentClient["startPrompt"]> | Awaited<ReturnType<AcpAgentClient["startPrompt"]>>;
} &
  Partial<
    Pick<
      AcpAgentClient,
      | "hasActiveAntigravityWorker"
      | "antigravityLaunchLink"
      | "antigravityWorkspaceMatches"
      | "closeIdleSessions"
      | "closeSessionForArchive"
      | "closeCommandDiscoverySession"
      | "closeSessionForTransfer"
      | "deleteSession"
      | "forkSession"
      | "retireManagedReviewSession"
      | "resumeSession"
      | "didSessionLoadReplayHistory"
      | "disconnected"
      | "hasActiveOperations"
      | "hasActiveSessionWork"
      | "hasActiveTurns"
      | "hasOpenSessions"
      | "hasRetainableSessions"
      | "listRewindPoints"
      | "isSessionCompacting"
      | "isSessionLoading"
      | "readLastTurnError"
      | "readReplayRevision"
      | "offersThoughtLevel"
      | "ownsSession"
      | "readProviderStatus"
      | "listGrokSkills"
      | "refreshGrokSkills"
      | "rebindAntigravityWorkspace"
      | "sendControlPrompt"
      | "sessionSupportsManagedReviewLedger"
      | "setRuntimeOption"
      | "setSessionAdditionalDirectories"
      | "steerSession"
      | "supportsArchivedSessionRestore"
      | "supportsJobMonitorControl"
      | "supportsSessionClose"
      | "supportsSessionLoad"
      | "supportsTurnSteering"
      | "usesManagedMcpGateway"
      | "rewindSession"
      | "waitForSessionLoad"
    >
  >;

export type AcpClientFactory = (agent: AcpInstalledAgentRecord) => AcpRuntimeClient;
export type AcpTransportFactory = (
  agent: AcpInstalledAgentRecord,
) => AcpJsonRpcTransport;
export type LocalAcpDiscovery = () => Promise<AcpInstalledAgentRecord[]>;

/**
 * Real local ACP discovery, and the only discovery that reaches outside this
 * process: it reads the operator's PwrAgent config, scans their machine for
 * installed CLIs, and may fetch a release listing from GitHub and install a
 * managed Grok build under the PwrAgent root before probing it.
 *
 * `AcpBackendAdapter` never reaches for this on its own — `discoverLocalAcpAgents`
 * is a required option, so the caller always says which discovery it wants. That
 * is deliberate: while the adapter defaulted to this factory, any test that
 * forgot to pass one silently inherited whatever the developer had installed,
 * and a plain `pnpm test` would download a Grok runtime into `~/.pwragent`
 * and then spend 5-16s per lookup probing it. Tests inject their own.
 */
export function createLocalAcpAgentDiscovery(params: {
  configStore: Pick<DesktopConfigStore, "read">;
  resolveEnv?: () => Promise<NodeJS.ProcessEnv>;
  runtimePolicy?: OwnerRuntimePolicy;
}): LocalAcpDiscovery {
  return async () => {
    const policy = params.runtimePolicy;
    // Chat-launch discovery runs through the kit's multi-install discovery
    // (same as the settings path), so the binary that launches is the
    // resolved active install (override → picked → first) and every agent's
    // cliPath override is honored — consistent with what Settings shows.
    // Read and parse provider settings once for discovery.
    const providers = params.configStore.read("providers");
    const preferences: Record<string, AcpAgentPreference> = {};
    const pinnedCommands: Record<string, string> = {};
    const enabledRegistryIds = ACP_LOCAL_AGENT_STRATEGIES
      .filter((strategy) =>
        policy
          ? policy.enabledBackends.includes(strategy.backendId as AppServerBackendKind)
          : acpProviderEnabledFromSnapshot(providers, strategy.id),
      )
      .map((strategy) => strategy.id);
    if (enabledRegistryIds.length === 0) {
      return [];
    }
    if (policy) {
      if (enabledRegistryIds.includes("opencode") && policy.opencodeCommand) {
        pinnedCommands.opencode = policy.opencodeCommand;
      }
    } else {
      for (const registryId of enabledRegistryIds) {
        const override = acpProviderCommandOverrideFromSnapshot(
          providers,
          registryId,
        );
        if (override) {
          preferences[registryId] = { overridePath: override };
        }
      }
    }
    const isPackaged = app?.isPackaged;
    const fixtureDiscovery = policy ? undefined : resolveE2eAcpDiscoveryOptions(isPackaged);
    const env = fixtureDiscovery?.env ?? await params.resolveEnv?.();
    const records = await discoverLocalAcpAgentRecords({
      enabledRegistryIds,
      useManagedGrok: !policy,
      useManagedAntigravity: !policy,
      useManagedOpenCode: !policy,
      ...(Object.keys(pinnedCommands).length > 0 ? { pinnedCommands } : {}),
      antigravitySelectionConfigPath: getAppStateMode() === "bootstrap"
        ? resolveBootstrapProfilePath("config.toml")
        : resolveActiveProfilePath("config.toml"),
      ...(Object.keys(preferences).length > 0 ? { preferences } : {}),
      ...(fixtureDiscovery ?? (env ? { env } : {})),
    });
    return records.map((record) => {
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
  };
}

/**
 * Inert discovery: reports no installed ACP agents and touches nothing outside
 * this process. This is what a `DesktopBackendRegistry` gets unless its caller
 * opts in to machine discovery, so a registry test that injects no stub fails
 * by finding no agents rather than by installing a Grok runtime.
 */
export const noLocalAcpAgentDiscovery: LocalAcpDiscovery = async () => [];

type AcpAgentStoreLike = AcpAgentStorage<AcpRegistrySnapshot, AcpInstalledAgentRecord>;

export type AcpSessionStoreLike =
  Pick<AcpSessionStorage, "getSession" | "listSessions"> &
  Partial<Pick<AcpSessionStorage,
    "upsertSession" | "deleteSession" | "listArchiveCleanupSessionsPage" | "listBackendIds" | "listAllSessions" | "listInventorySessions"
  >>;

type AcpClientEntry = {
  client: AcpRuntimeClient;
  launchIdentity: string;
  promise: Promise<AcpRuntimeClient>;
  initialized?: boolean;
  supportsSessionLoad: boolean;
  workspaceCwd?: string;
  // An undefined key holds the front while a session is joining it.
  leases?: Map<string | undefined, AcpSessionLease>;
  environmentSessions?: Set<string>;
  claimedSessions?: Set<string>;
  poolKey?: string;
  sharedSlot?: AcpClientSlot;
  disposalStarted?: boolean;
  disposePromise?: Promise<void>;
};

type AcpSessionLease = { count: number; drained?: PromiseWithResolvers<void> };

export type AcpClientLease<Client = AcpRuntimeClient> = Disposable & { client: Client };

type AcpNewSessionLease = AcpClientLease & {
  bindSession(sessionId: string): void;
  releaseUnused?: () => Promise<void>;
};

function antigravityWorkspaceFrontCwd(agent: AcpInstalledAgentRecord, cwd?: string): string | undefined {
  return agent.backendId === "acp:antigravity"
    && supportsAntigravityWorkspacePool(agent.version) && cwd && path.isAbsolute(cwd)
    ? path.resolve(cwd)
    : undefined;
}

/** Keep setup variables after their process stops so the next request can reload. */
type AcpEnvironmentClient = {
  environmentKey: string;
  shellEnvironment?: Record<string, string>;
  entry?: AcpClientEntry;
};

type AcpEphemeralRun = {
  drained: Promise<{ error?: unknown }>;
  transport?: AcpJsonRpcTransport;
  closePromise?: Promise<void>;
};

type AcpLiveTurnUsage = {
  model?: string;
  tokenUsage: AcpTokenUsage;
};

export type AcpPromptPayload = {
  prompt: string;
  promptContent: AcpPromptContentBlock[];
  parts: AppServerThreadMessagePart[];
};

export type AcpRuntimeCapabilityProbe = (
  agent: AcpInstalledAgentRecord,
  canProbe: () => boolean,
  signal: AbortSignal,
) => Promise<AcpInstalledAgentRecord>;

export type AcpBackendAdapterOptions = {
  /** Account plan limits shared with the other providers; a private store when absent. */
  planLimits?: PlanLimitStore;
  acpAgentStore?: Pick<
    AcpAgentStoreLike,
    "getInstalledAgent" | "listInstalledAgents" | "upsertInstalledAgent"
  > | null;
  acpRolloutStore?: (Pick<AcpRolloutStore, "appendUpdate" | "readReplay" | "readUpdates">
    & Partial<Pick<AcpRolloutStore, "deleteSession" | "readUpdatesAsync" | "hasArchiveReplay" | "readArchiveReplay"
      | "writeArchiveReplay" | "deleteArchiveReplay" | "passiveSource" | "readOverlayCut">>) | null;
  acpSessionStore?: AcpSessionStoreLike | null;
  captureStores: ProtocolCaptureStore[];
  /** Registry-owned endpoint shared with Codex and Claude. */
  agentToolMcpServer?: AgentToolMcpServerLike;
  readJobMonitorCreationPreference?: (backend: AcpBackendId, sessionId: string) => Promise<boolean>;
  isTaskMonitorThread?: (backend: AcpBackendId, threadId: string) => boolean;
  createAcpClient?: AcpClientFactory;
  assertOwnerAdmission?: () => void;
  createAcpTransport?: AcpTransportFactory;
  /** Resolve the base process environment (e.g. hydrated interactive login-shell env on macOS) for ACP transports and client terminals. */
  resolveBaseEnv?: () => Promise<NodeJS.ProcessEnv | undefined> | NodeJS.ProcessEnv | undefined;
  /** Host policy on an Outpost (desktop leaves this unset). */
  runtimePolicy?: OwnerRuntimePolicy;
  /** Resolve secret-free OpenCode provider config + secret env vars at launch time. */
  resolveOpenCodeRuntimeConfig?: (context?: {
    executionMode?: ThreadExecutionMode;
  }) => Promise<OpenCodeRuntimeConfig | undefined> | OpenCodeRuntimeConfig | undefined;
  /** An agent's Settings environment rows with vault keys read, added to each process it starts. */
  resolveProviderEnvOverlay?: (backend: AcpBackendId) => Promise<ProviderEnvOverlayResolution>;
  /** Changes whenever an agent's Settings environment would; holds no secret. */
  providerEnvRevision?: (backend: AcpBackendId) => string | undefined;
  /** Model IDs the operator added in Settings for an agent. */
  readCustomModels?: (backend: AcpBackendId) => readonly ProviderCustomModel[] | undefined;
  /** Resolve in-memory OpenCode provider catalog states and skipped vault keys for BackendSummary. */
  resolveOpenCodeCatalogSummary?: () => {
    openCodeModelProviders: OpenCodeModelProviderCatalogState[];
    openCodeSkippedKeys: OpenCodeSkippedVaultKey[];
    excludedProviderIds?: readonly string[];
    outpostModels?: readonly BackendModelOption[];
    /** On Outposts, only current non-managed providers may use cached ACP rows unchecked. */
    unproxiedProviderIds?: readonly string[];
  };
  readAntigravityUsage?: typeof readAntigravityUsage;
  antigravityUsageRoot?: string;
  /** Override the home directory searched for `~/.gemini/antigravity-cli/brain` (used in tests). */
  antigravityBrainHomeDir?: string;
  resolveAntigravityUsageAccountKey?: () => string | undefined;
  resolveQuotaAccountKey?: (backend: AcpBackendId) => string | undefined;
  quotaHoldStorage?: AcpQuotaHoldStorage;
  onQuotaHoldEntered?: (backend: AcpBackendId) => void;
  antigravityTokenMiserHook?: AntigravityTokenMiserHookConfig;
  opencodeTokenMiserHook?: OpenCodeTokenMiserHookConfig;
  /**
   * Writes PwrAgent's bundled skills and returns their folders, which an
   * OpenCode thread session loads as native skills.
   */
  resolveOpenCodeSkillRoots?: () => Promise<readonly string[]>;
  /**
   * Required so no caller can silently inherit machine-wide discovery.
   * Production passes `createLocalAcpAgentDiscovery(...)`; tests pass a stub.
   */
  discoverLocalAcpAgents: LocalAcpDiscovery;
  isAcpAgentEnabled?: (registryId: string) => boolean;
  resolveProviderDependencyFingerprint?: (
    registryId: string,
  ) => string | undefined;
  checkGrokCliUpdate?: typeof checkGrokCliUpdate | null;
  /**
   * Probes one agent's runtime capabilities over ACP and returns its record
   * with the outcome folded in. Startup uses it only for an agent whose runtime
   * changed (see `shouldProbeAcpCapabilitiesAfterRuntimeChange`). Defaults to the real
   * probe once app state is initialized; `null` disables it.
   */
  probeAcpRuntimeCapabilities?: AcpRuntimeCapabilityProbe | null;
  resolveMcpConnectionServers?: (context: {
    backendId: AcpBackendId;
    sessionId?: string;
  }) => Promise<AcpMcpServerRegistration | undefined>;
  managedMcpGatewayAvailable?: boolean;
  closeTimeoutMs?: number;
  emit: (event: AgentEvent) => Promise<void>;
  handleServerRequest: (
    backend: AcpBackendId,
    request: AppServerPendingRequestNotification,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  onGrokWakeReleased?: (sessionId: string) => void;
  onFollowUpTurnStarted?: (turn: { backend: AcpBackendId; threadId: string; turnId: string }) => void;
  onTurnTerminalIngress?: (turn: { backend: AcpBackendId; threadId: string; turnId: string }) => void;
  recordSubAgents?: (params: {
    backend: AcpBackendId;
    threadId: string;
    subAgents: AcpSubAgentCard[];
  }) => Promise<void>;
};

export function readAcpUpdateKind(
  update: Record<string, unknown>,
): string | undefined {
  const kind =
    update.sessionUpdate ?? update.session_update ?? update.kind ?? update.type;
  return typeof kind === "string" ? kind : undefined;
}

export function readAcpUpdateText(
  update: Record<string, unknown>,
): string | undefined {
  if (typeof update.text === "string") {
    return update.text;
  }
  if (typeof update.outputText === "string") {
    return update.outputText;
  }
  if (typeof update.output_text === "string") {
    return update.output_text;
  }
  return readAcpContentText(update.content);
}

function observedAcpSessionHistoryReplay(
  client: AcpRuntimeClient,
  sessionId: string,
): boolean | undefined {
  return client.didSessionLoadReplayHistory?.(sessionId);
}

function acpSteeredUserMessageNotification(params: {
  threadId: string;
  turnId: string;
  update: Record<string, unknown>;
}): AppServerNotification {
  const messageId =
    typeof params.update.messageId === "string" && params.update.messageId.trim()
      ? params.update.messageId
      : `user:${params.turnId}:steer`;
  const text = typeof params.update.prompt === "string" ? params.update.prompt : "";
  const content = Array.isArray(params.update.parts)
    ? (params.update.parts as AppServerThreadMessagePart[])
    : undefined;
  const createdAt =
    typeof params.update.createdAt === "number" && Number.isFinite(params.update.createdAt)
      ? params.update.createdAt
      : undefined;
  return {
    method: "item/completed",
    params: {
      threadId: params.threadId,
      turnId: params.turnId,
      item: {
        id: messageId,
        type: "userMessage",
        text,
        steered: true,
        ...(content?.length ? { content } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
      },
    },
  };
}

export function readKimiYoloExecutionModeFromText(
  text: string,
): ThreadExecutionMode | undefined {
  const normalized = text.toLowerCase();
  if (normalized.includes("all actions will be auto-approved")) {
    return "full-access";
  }
  if (normalized.includes("tool calls remain auto-approved")) {
    return "full-access";
  }
  if (normalized.includes("actions will require approval")) {
    return "default";
  }
  return undefined;
}

function liveToolNotificationKey(
  backend: AcpBackendId,
  notification: AppServerNotification,
): string | undefined {
  const params = asPlainRecord(notification.params);
  const item = asPlainRecord(params?.item);
  const threadId = readNonEmptyString(params, "threadId");
  const turnId = readNonEmptyString(params, "turnId") ?? "no-turn";
  const itemId = readNonEmptyString(item, "id");
  return threadId && itemId
    ? `${backend}:${threadId}:${turnId}:${itemId}`
    : undefined;
}

const cachedToolImageFingerprints = new WeakMap<
  object,
  { url: string | undefined; alt: string | undefined; summary: { urlHash?: string; urlLength?: number; alt?: string } }
>();

function liveToolImageFingerprintSummary(
  image: unknown,
): { urlHash?: string; urlLength?: number; alt?: string } | undefined {
  const record = asPlainRecord(image);
  if (!record) {
    return undefined;
  }
  const url = typeof record.url === "string" ? record.url : undefined;
  const alt = typeof record.alt === "string" ? record.alt : undefined;
  const cached = cachedToolImageFingerprints.get(record);
  if (cached && cached.url === url && cached.alt === alt) {
    return cached.summary;
  }
  const summary = {
    urlHash: url ? hashString(url) : undefined,
    urlLength: url?.length,
    alt,
  };
  cachedToolImageFingerprints.set(record, { url, alt, summary });
  return summary;
}

function liveToolNotificationFingerprint(
  notification: AppServerNotification,
): string | undefined {
  const params = asPlainRecord(notification.params);
  const item = asPlainRecord(params?.item);
  if (!item) {
    return undefined;
  }
  const data = asPlainRecord(item.data);
  const output = readNonEmptyString(data, "output") ?? "";
  const fileDiff = asPlainRecord(item.fileDiff);
  const diff = typeof fileDiff?.diff === "string" ? fileDiff.diff : undefined;
  const images = Array.isArray(item.images)
    ? item.images.map(liveToolImageFingerprintSummary)
    : undefined;
  return JSON.stringify({
    method: notification.method,
    type: item.type,
    toolName: item.toolName,
    status: item.status,
    command: item.command,
    commandActions: item.commandActions,
    outputHash: hashString(output),
    outputLength: output.length,
    title: item.title,
    summary: readNonEmptyString(item, "summary"),
    error: readNonEmptyString(item, "error"),
    exitCode: typeof item.exitCode === "number" ? item.exitCode : undefined,
    path: item.path,
    fileDiff: fileDiff && { ...fileDiff, diff: diff && hashString(diff), diffLength: diff?.length },
    ...(images?.length ? { images } : {}),
  });
}

function acpCompletedAssistantMessagePhase(
  phase: AppServerThreadMessageEntry["phase"] | undefined,
  isTerminalSuccess: boolean,
): AppServerThreadMessageEntry["phase"] | undefined {
  if (phase === "commentary") {
    return "commentary";
  }
  return isTerminalSuccess ? phase : "partial";
}

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readNonEmptyString(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function hashString(value: string): string {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0;
  }
  return hash.toString(16);
}

function normalizeSessionAdditionalDirectories(
  directories: readonly string[],
  primaryCwd?: string,
): string[] {
  const normalizedPrimary = primaryCwd?.trim() ? path.resolve(primaryCwd.trim()) : undefined;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const dir of directories) {
    const trimmed = dir.trim();
    if (!trimmed) {
      continue;
    }
    const resolved = path.resolve(trimmed);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    const primaryKey = normalizedPrimary
      ? (process.platform === "win32" ? normalizedPrimary.toLowerCase() : normalizedPrimary)
      : undefined;
    if (key === primaryKey || seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

export function buildAcpCapabilities(
  agentCapabilities?: AcpAgentCapabilities,
  runtimeCapabilities?: BackendAcpRuntimeCapabilities,
): BackendCapabilities {
  return {
    listThreads: true,
    createThread: true,
    // ACP `session/fork` takes no turn boundary, so a fork starts at the tip.
    ...(acpRuntimeSupportsSessionFork(runtimeCapabilities)
      ? { forkThread: true, threadForkFromTurn: { scope: "latest-turn" as const } }
      : {}),
    resumeThread: true,
    archiveThread: true,
    restoreThread: true,
    archiveWorktree: false,
    restoreWorktree: false,
    renameThread: true,
    readThread: true,
    startTurn: true,
    startReview: agentCapabilities?.managedReview === true,
    reviewRunner: agentCapabilities?.managedReview === true,
    reviewRunMode: true,
    reviewAutoFix: true,
    reviewPullRequestSet: true,
    reviewCodexSubAgent: false,
    interruptTurn: true,
    steerTurn: agentCapabilities?.steerTurn === true,
    transcriptPagination: false,
    toolUse: true,
    approvalRequests: true,
    multiDirectoryThreads: true,
    ...(agentCapabilities?.conversationRewind
      ? { threadRewind: { files: false, undo: false } }
      : {}),
  };
}

export function describeInstalledAcpBackend(
  agent: AcpInstalledAgentRecord,
  runtimePolicy?: OwnerRuntimePolicy,
): BackendSummary {
  const runtimeCapabilities = acpRuntimeCapabilitiesForAgent(agent);
  const actionRequired = installedAcpRecordActionRequiredMessage(agent);
  const available =
    agent.installStatus === "installed"
    && (agent.authStatus === "not-required" || agent.authStatus === "authenticated")
    && actionRequired === undefined;
  const unavailableReason =
    available
      ? undefined
      : actionRequired ?? agent.lastError ??
        (agent.authStatus === "required"
          ? "ACP agent authentication required"
          : "ACP agent unavailable");

  return {
    kind: agent.backendId,
    source: "acp",
    label: formatAcpAgentDisplayName(agent),
    available,
    acp: {
      registryId: agent.registryId,
      version: agent.version,
      distributionKinds: [agent.distributionKind],
      installStatus: agent.installStatus,
      authStatus: agent.authStatus,
      verificationStatus: agent.verificationStatus,
      installedAt: agent.installedAt,
      updatedAt: agent.updatedAt,
      repositoryUrl: agent.registryAgent?.repositoryUrl,
      websiteUrl: agent.registryAgent?.websiteUrl,
      allowlistRuleId: agent.allowlistRuleId,
      license: agent.registryAgent?.license,
      runtime: runtimeCapabilities,
    },
    methods: [
      "session/new",
      ...(acpRuntimeSupportsSessionLoad(runtimeCapabilities)
        ? ["session/load"]
        : []),
      ...(runtimeCapabilities?.agentCapabilities?.session?.list === true
        ? ["session/list"]
        : []),
      ...(acpRuntimeSupportsSessionResume(runtimeCapabilities)
        || runtimeCapabilities?.protocolGeneration === 2
        ? ["session/resume"]
        : []),
      ...(acpRuntimeSupportsSessionFork(runtimeCapabilities)
        ? ["session/fork"]
        : []),
      ...(runtimeCapabilities?.agentCapabilities?.session?.close === true
        ? ["session/close"]
        : []),
      ...(acpRuntimeSupportsSessionDelete(runtimeCapabilities)
        ? ["session/delete"]
        : []),
      "session/prompt",
      "session/cancel",
      ...(acpRuntimeSupportsLogout(runtimeCapabilities)
        ? [runtimeCapabilities?.protocolGeneration === 2 ? "auth/logout" : "logout"]
        : []),
      ...(runtimeCapabilities?.protocolGeneration === 2
        && acpRuntimeSupportsProviders(runtimeCapabilities)
        ? ["providers/list"]
        : []),
    ],
    capabilities: buildAcpCapabilities(
      effectiveAcpAgentCapabilities(agent),
      runtimeCapabilities,
    ),
    executionModes: buildAcpExecutionModes(
      agent,
      runtimeCapabilities,
      available,
      unavailableReason,
      runtimePolicy,
    ),
    launchpadOptions: buildAcpLaunchpadOptions(
      runtimeCapabilities,
      agent.registryId,
    ),
    unavailableReason,
  };
}

async function withAcpSessionEnvironment(
  descriptor: AcpLaunchDescriptor,
  shellEnvironment?: Record<string, string>,
  resolveBaseEnv?: () => Promise<NodeJS.ProcessEnv | undefined> | NodeJS.ProcessEnv | undefined,
): Promise<AcpLaunchDescriptor> {
  const allowedShellEnvironment = filterAllowedCapturedShellEnvironment(shellEnvironment);
  const env = { ...descriptor.env, ...allowedShellEnvironment };
  // The shell can configure a standalone CLI. PwrAgent owns updates to its
  // verified binaries even when a session supplies a different environment.
  if (
    descriptor.backendId === "acp:antigravity"
    && Object.entries(MANAGED_ANTIGRAVITY_ENV).some(([key, value]) => env[key] !== value)
  ) {
    const needsPathLookup = path.basename(descriptor.command) === descriptor.command;
    const lookupEnv = needsPathLookup
      ? { ...((await resolveBaseEnv?.()) ?? await resolveHostSpawnEnv()), ...env }
      : env;
    if (await isManagedAntigravityCommand(descriptor.command, {
      cwd: descriptor.cwd,
      env: lookupEnv,
    })) {
      Object.assign(env, MANAGED_ANTIGRAVITY_ENV);
    }
  }
  return { ...descriptor, env };
}

function formatAcpAgentDisplayName(agent: AcpInstalledAgentRecord): string {
  if (agent.registryId === "antigravity") {
    return "Antigravity";
  }
  if (agent.registryId === "gemini") {
    return "Gemini";
  }
  if (agent.registryId === "kimi") {
    return "Kimi";
  }
  if (agent.registryId === "qwen") {
    return "Qwen";
  }
  return agent.name;
}

function acpRuntimeCapabilitiesForAgent(
  agent: AcpInstalledAgentRecord,
): BackendAcpRuntimeCapabilities | undefined {
  return hasSupportedCachedGrokCapabilities(agent)
    ? agent.runtimeCapabilities
    : undefined;
}

/** These builds fetched and used the HTTP catalog after close/load. See protocol-captures.md. */
function verifiedJobMonitorCatalogBuild(agent: AcpInstalledAgentRecord): boolean {
  return (agent.backendId === "acp:antigravity" && agent.version === "1.5.14")
    || (agent.backendId === "acp:grok"
      && (agent.version === "1.0.45-pwragent.2" || agent.version === "1.0.77"));
}

function hasConfirmedAntigravityAccess(
  agent: Pick<
    AcpInstalledAgentRecord,
    "lastDiscoveredAt" | "lastDiscoveryError" | "runtimeCapabilities"
  >,
): boolean {
  if (agent.lastDiscoveryError !== undefined) {
    return false;
  }
  return agent.lastDiscoveredAt !== undefined
    || agent.runtimeCapabilities?.status === "discovered";
}

function normalizeInstalledAcpAgent(
  agent: AcpInstalledAgentRecord,
): AcpInstalledAgentRecord {
  const actionRequired = installedAcpRecordActionRequiredMessage(agent);
  const runtimeCapabilities = acpRuntimeCapabilitiesForAgent(agent);
  const preserveRestriction =
    runtimeCapabilities === undefined
    && agent.runtimeCapabilities !== undefined
    && actionRequired !== undefined
    && acpDiscoveryActionRequiredMessage(agent.registryId, agent.lastDiscoveryError) === undefined;
  if (runtimeCapabilities === agent.runtimeCapabilities && !preserveRestriction) {
    return agent;
  }
  return {
    ...agent,
    runtimeCapabilities,
    ...(preserveRestriction ? { lastDiscoveryError: actionRequired } : {}),
  };
}

function recoverLegacyAntigravitySelection(agent: AcpInstalledAgentRecord): AcpInstalledAgentRecord {
  const descriptor = agent.launchDescriptor;
  if (agent.registryId !== "antigravity" || !descriptor
    || descriptor.managedAntigravityFallback !== undefined
    || descriptor.env.AGY_CLI_DISABLE_AUTO_UPDATE !== MANAGED_ANTIGRAVITY_ENV.AGY_CLI_DISABLE_AUTO_UPDATE) return agent;
  // Old discovery persisted both managed ownership and where the chosen
  // instance came from. Only those records can establish automatic selection.
  const source = agent.instances?.find((instance) => instance.command === descriptor.command)?.source;
  return source === "path" || source === "fallback"
    ? { ...agent, launchDescriptor: { ...descriptor, managedAntigravityFallback: true } }
    : agent;
}

function rewindPointShowsPrompt(
  point: { promptIndex: number; promptPreview: string },
  promptText: string,
): boolean {
  // Grok sent no preview; `listRewindPoints` filled in a placeholder.
  if (point.promptPreview === `Prompt ${point.promptIndex + 1}`) {
    return true;
  }
  const normalize = (value: string): string =>
    value.replace(/\s+/g, " ").trim().toLowerCase();
  const preview = normalize(point.promptPreview)
    .replace(/(?:\u2026|\.\.\.)$/, "")
    .trimEnd()
    .slice(0, 40);
  const text = normalize(promptText);
  return text.startsWith(preview) || preview.startsWith(text);
}

function effectiveAcpAgentCapabilities(
  agent: AcpInstalledAgentRecord,
): AcpAgentCapabilities {
  const catalog = acpAgentCapabilitiesForRegistryId(agent.registryId);
  const configured = {
    ...catalog,
    ...agent.capabilities,
  };
  return {
    ...configured,
    // PwrAgent owns managed review. Older discovery records can have a stale value.
    managedReview: catalog.managedReview,
    // Official Grok Build steers natively via `_x.ai/interject`.
    // Antigravity 1.5.0+ and OpenCode steer natively through overlapping
    // `session/prompt` calls; Antigravity 1.4.x queues concurrent prompts instead.
    steerTurn:
      (agent.registryId === "antigravity"
        && isAntigravitySteerableVersion(
          agent.runtimeCapabilities?.agentInfo?.version ?? agent.version,
        ))
      || agent.registryId === "grok"
      || agent.registryId === "opencode",
    liveWorkspaceHandoff:
      configured.liveWorkspaceHandoff ||
      agent.runtimeCapabilities?.agentCapabilities?.loadSession === true,
  };
}

function resolveDefaultAcpRolloutRoot(): string {
  return getAppStateMode() === "bootstrap"
    ? resolveBootstrapProfilePath("state/acp-rollouts")
    : resolveActiveProfilePath("state/acp-rollouts");
}

/**
 * Whether the agent advertises its OWN runtime mode selector that the renderer
 * will surface as a dropdown. Reads the same `acpRuntimeModeSelector` as the
 * renderer's `getAcpRuntimeModeControl`, so the two never disagree (which is
 * what produced the #658 double-dropdown): Grok's `permission_mode`, else a
 * `configOptions` entry of category "mode", else an ACP `SessionModeState`
 * (`modes.availableModes`), with ≥2 choices.
 */
export function acpAdvertisesRuntimeModeSelector(
  runtimeCapabilities: BackendAcpRuntimeCapabilities | undefined,
): boolean {
  return (acpRuntimeModeSelector(runtimeCapabilities)?.choices.length ?? 0) >= 2;
}

function buildAcpExecutionModes(
  agent: AcpInstalledAgentRecord,
  runtimeCapabilities: BackendAcpRuntimeCapabilities | undefined,
  available: boolean,
  unavailableReason: string | undefined,
  runtimePolicy?: OwnerRuntimePolicy,
): BackendSummary["executionModes"] {
  if (agent.registryId === "opencode" && runtimePolicy) {
    return [
      {
        mode: "default",
        label: "Default Access",
        available,
        isDefault: true,
        unavailableReason,
      },
      {
        mode: "auto",
        label: "Auto",
        available,
        unavailableReason,
      },
      {
        mode: "full-access",
        label: "Full Access",
        available,
        unavailableReason,
      },
    ];
  }
  // Kimi exposes /yolo, Grok exposes /always-approve on|off. Both flip the
  // session-wide approval policy via slash command; the registry treats them
  // identically at this layer (the per-agent slash command text + response
  // parsing lives in backend-registry.ts).
  if (agent.registryId !== "kimi" && agent.registryId !== "grok" && agent.registryId !== "antigravity") {
    return [];
  }
  // If the agent advertises its OWN runtime "mode" selector (kimi surfaces
  // Default/Plan/Auto/Yolo via session capabilities), that is the single
  // source of truth for approval policy. Surfacing these hardcoded
  // Default/Full Access modes on top produced TWO overlapping mode dropdowns
  // (#658) that mirror each other — and the legacy slash-command path they
  // drive (kimi `/yolo`) is rejected by current kimi, failing the launch.
  // Grok's native modes control planning. Only its explicit permission_mode
  // config can replace the slash-driven permission control.
  if (agent.registryId !== "antigravity" && (agent.registryId === "grok"
    ? hasGrokPermissionModeConfigOption(runtimeCapabilities)
    : acpAdvertisesRuntimeModeSelector(runtimeCapabilities))) {
    return [];
  }
  if (agent.registryId === "grok") {
    return [
      {
        mode: "default",
        label: "Default Access",
        available,
        isDefault: true,
        unavailableReason,
      },
      {
        mode: "auto",
        label: "Auto",
        available,
        unavailableReason,
      },
      {
        mode: "full-access",
        label: "Full Access",
        available,
        unavailableReason,
      },
    ];
  }
  return [
    {
      mode: "default",
      label: "Default Access",
      available,
      isDefault: true,
      unavailableReason,
    },
    {
      mode: "full-access",
      label: "Full Access",
      available,
      unavailableReason,
    },
  ];
}

function annotateOpenCodeModelOption(option: BackendModelOption): BackendModelOption {
  const providerId = openCodeProviderIdOfModel(option.id);
  const rawLabel = option.label?.trim();
  let prefixLabel: string | undefined;
  let cleanLabel = rawLabel;
  if (rawLabel) {
    const slash = rawLabel.indexOf("/");
    if (slash > 0 && slash < rawLabel.length - 1) {
      prefixLabel = rawLabel.slice(0, slash).trim() || undefined;
      cleanLabel = rawLabel.slice(slash + 1).trim() || rawLabel;
    }
  }
  if (!providerId) {
    return cleanLabel && cleanLabel !== option.label
      ? { ...option, label: cleanLabel }
      : option;
  }
  const providerName = option.providerLabel?.trim() || prefixLabel || providerId;
  return {
    ...option,
    ...(cleanLabel ? { label: cleanLabel } : {}),
    providerId,
    providerLabel: formatOpenCodeProviderLabel(providerName),
  };
}

export function buildAcpLaunchpadOptions(
  runtimeCapabilities: BackendAcpRuntimeCapabilities | undefined,
  registryId?: string,
): BackendLaunchpadOptions | undefined {
  if (registryId === "antigravity") {
    runtimeCapabilities = withAntigravityModelCatalog(runtimeCapabilities);
  }
  const modelOptions =
    runtimeCapabilities?.models?.availableModels.map(
      (model): BackendModelOption => {
        const isGrok45 = registryId === "grok" && model.id === "grok-4.5";
        return {
          id: model.id,
          label: model.label,
          current: runtimeCapabilities.models?.currentModelId === model.id,
          ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
          defaultReasoningEffort:
            model.defaultReasoningEffort ?? (isGrok45 ? "high" : undefined),
          reasoningEfforts:
            model.reasoningEfforts ??
            (isGrok45 ? ["low", "medium", "high"] : undefined),
          supportsReasoning:
            model.supportsReasoning ?? (isGrok45 ? true : undefined),
        };
      },
    ) ?? [];
  if (registryId === "grok" && runtimeCapabilities?.models?.availableModels.length === 0) {
    return { models: [] };
  }
  const configModelOption =
    runtimeCapabilities?.configOptions
      ?.find((option) => option.category === "model")
      ?.values.map(
        (value): BackendModelOption => ({
          id: value.value,
          label: value.label,
          current: runtimeCapabilities.configOptions?.some(
            (option) =>
              option.category === "model" &&
              option.currentValue === value.value,
          ),
        }),
      ) ?? [];
  const rawModels = modelOptions.length > 0 ? modelOptions : configModelOption;
  const models = registryId === "opencode"
    ? rawModels.map(annotateOpenCodeModelOption)
    : rawModels;
  return models.length > 0 ? { models } : undefined;
}

/**
 * Strip cached OpenCode model options belonging to configured providers whose
 * `harnesses` setting excludes `"opencode"` so Codex-only providers drop from
 * OpenCode's picker immediately, before OpenCode next restarts and re-probes.
 */
export function filterOpenCodeLaunchpadOptions(
  launchpadOptions: BackendLaunchpadOptions | undefined,
  excludedProviderIds: readonly string[] | undefined,
  outpostModels?: readonly BackendModelOption[],
  unproxiedProviderIds?: readonly string[],
): BackendLaunchpadOptions | undefined {
  if (outpostModels?.length || unproxiedProviderIds) {
    // ACP can still advertise the previous grant until its next probe.
    // Keep richer probe metadata only for models the current grant offers.
    const retained = unproxiedProviderIds && new Set(unproxiedProviderIds);
    const pending = new Map(outpostModels?.map((model) => [model.id, model]));
    const models = (launchpadOptions?.models ?? []).filter((model) => {
      if (pending.delete(model.id)) return true;
      const id = model.providerId ?? openCodeProviderIdOfModel(model.id);
      return !retained || !id || retained.has(id);
    });
    models.push(...pending.values());
    launchpadOptions = models.length ? { ...launchpadOptions, models } : undefined;
  }
  if (!launchpadOptions?.models || !excludedProviderIds?.length) {
    return launchpadOptions;
  }
  const excluded = new Set(excludedProviderIds);
  const filtered = launchpadOptions.models.filter((model) => {
    const providerId = model.providerId ?? openCodeProviderIdOfModel(model.id);
    return !providerId || !excluded.has(providerId);
  });
  if (filtered.length === launchpadOptions.models.length) {
    return launchpadOptions;
  }
  return filtered.length > 0
    ? { ...launchpadOptions, models: filtered }
    : undefined;
}

export function findAcpModelConfigOption(
  runtimeCapabilities: BackendAcpRuntimeCapabilities | undefined,
) {
  return runtimeCapabilities?.configOptions?.find(
    (option) => option.category === "model",
  );
}

export function findAcpThoughtLevelConfigOption(
  runtimeCapabilities: BackendAcpRuntimeCapabilities | undefined,
) {
  return runtimeCapabilities?.configOptions?.find(
    (option) => option.category === "thought_level",
  );
}

export function withAcpModelRuntimeSelection(params: {
  runtime: BackendAcpSessionRuntimeState | undefined;
  runtimeCapabilities: BackendAcpRuntimeCapabilities | undefined;
  model: string | undefined;
  reasoningEffort?: string;
  now: number;
}): BackendAcpSessionRuntimeState | undefined {
  const model = params.model?.trim();
  if (!model) {
    return params.runtime;
  }

  const modelConfigOption = findAcpModelConfigOption(params.runtimeCapabilities);
  const hasModelList = Array.isArray(params.runtimeCapabilities?.models?.availableModels);
  const hasAdvertisedModel =
    params.runtimeCapabilities?.models?.availableModels.some(
      (option) => option.id === model,
    ) ?? false;
  const shouldSetCurrentModelId =
    !modelConfigOption && (hasAdvertisedModel || !hasModelList);
  // `model` is what this runtime selects. A `currentModelId` left from an
  // earlier selection is stale once a config option or an unadvertised id
  // carries this one: `readAcpSelectedModel` answers with it ahead of the
  // config value, and replaying the runtime would re-select that model — with
  // this runtime's thought level, which the other model may not offer.
  //
  // A config option owns the selection outright, so the id stays out of the
  // runtime even when it agrees; carrying it only makes the replay write the
  // same model twice. Without one, an id that already names this model is a
  // true selection the agent never advertised, so it is kept.
  const currentModelId =
    shouldSetCurrentModelId
    || (!modelConfigOption && params.runtime?.currentModelId === model)
      ? model
      : undefined;
  const configValues = modelConfigOption
    ? {
        ...(params.runtime?.configValues ?? {}),
        [modelConfigOption.id]: model,
      }
    : params.runtime?.configValues;
  const thoughtLevelConfigOption = findAcpThoughtLevelConfigOption(
    params.runtimeCapabilities,
  );
  const configValuesWithReasoning =
    params.reasoningEffort && thoughtLevelConfigOption
      ? {
          ...(configValues ?? {}),
          [thoughtLevelConfigOption.id]: params.reasoningEffort,
        }
      : configValues;

  return {
    ...params.runtime,
    // Written unconditionally, including as `undefined`: the key has to
    // override the spread above, which still holds the previous selection.
    currentModelId,
    ...(params.reasoningEffort
      ? { reasoningEffort: params.reasoningEffort }
      : {}),
    ...(configValuesWithReasoning
      ? { configValues: configValuesWithReasoning }
      : {}),
    updatedAt: Math.max(params.runtime?.updatedAt ?? 0, params.now),
  };
}

export function mergeAcpRuntimeState(
  current: BackendAcpSessionRuntimeState | undefined,
  patch: BackendAcpSessionRuntimeState | undefined,
): BackendAcpSessionRuntimeState | undefined {
  if (!current && !patch) {
    return undefined;
  }
  return {
    ...current,
    ...patch,
    configValues: {
      ...(current?.configValues ?? {}),
      ...(patch?.configValues ?? {}),
    },
  };
}

export function acpSessionToThreadSummary(
  session: AcpSessionMetadata,
  capabilities?: AcpAgentCapabilities,
): AppServerThreadSummary {
  return projectAcpSessionThread(session, capabilities, session.cwd ? path.basename(session.cwd) : "");
}

export function acpSessionLoadFallbackReplay(
  session: AcpSessionMetadata,
  error: unknown,
): AppServerThreadReplay {
  const message = error instanceof Error ? error.message : String(error);
  return {
    entries: [
      {
        type: "activity",
        id: `acp-load-failed:${session.sessionId}`,
        createdAt: Date.now(),
        summary: "ACP transcript unavailable",
        status: "failed",
        details: [
          {
            id: `acp-load-failed:${session.sessionId}:detail`,
            kind: "read",
            label: message,
          },
        ],
      },
    ],
    messages: [],
    pagination: {
      supportsPagination: false,
      hasPreviousPage: false,
    },
    threadStatus: acpSessionThreadStatus(session.status),
  };
}

export function acpSessionThreadStatus(
  status: AcpSessionMetadata["status"],
): AppServerThreadStatus {
  return status === "active" || status === "idle" || status === "unknown"
    ? status
    : "unknown";
}

function antigravityWorkspaceAgentSessionId(session: AcpSessionMetadata): string | undefined {
  return session.antigravityWorkspaceRebound ? session.agentSessionId ?? session.sessionId : undefined;
}

function selectedAcpModel(
  agent: AcpInstalledAgentRecord,
  session: AcpSessionMetadata | undefined,
): string | undefined {
  return (
    readAcpSelectedModel(session?.acpRuntime) ??
    agent.runtimeCapabilities?.models?.currentModelId ??
    agent.runtimeCapabilities?.configOptions?.find(
      (option) => option.category === "model",
    )?.currentValue
  );
}

export function isAcpSessionMissingForProjectError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("No previous sessions found for this project") ||
    message.includes("Unknown sessionId")
  );
}


export async function inputToAcpPrompt(
  input: AppServerTurnInputItem[],
  options?: {
    /**
     * The thread whose asset store keeps a copy of each local image. The
     * recorded prompt replays from these parts, so an image part must point
     * at a file that outlives the turn: a federated image arrives in an
     * expiring receive folder, and a picked file can move.
     */
    owner?: ThreadAssetOwner;
    privateStorageRoots?: readonly string[];
    /**
     * Whether the turn's model can view images. A model that cannot is told
     * so in place of the image's name line, which otherwise reads like a
     * file to go and find. An agent that refuses image prompts also gets no
     * image block; the recorded parts keep the image for the transcript.
     */
    imageInput?: AcpImageInput;
  },
): Promise<AcpPromptPayload | undefined> {
  const unviewable = acpImageInputUnviewable(options?.imageInput);
  const sendsImageBlocks = options?.imageInput !== "refused";
  const promptContent: AcpPromptContentBlock[] = [];
  const parts: AppServerThreadMessagePart[] = [];
  const hasPromptText = input.some(
    (item) => (item.type === "text" && item.text.trim().length > 0) || item.type === "localFile",
  );

  let lastPromptContentWasUserText = false;
  for (const item of input) {
    if (item.type === "text") {
      const text = item.text.trim();
      if (text) {
        const previousBlock = promptContent[promptContent.length - 1];
        if (lastPromptContentWasUserText && previousBlock?.type === "text") {
          previousBlock.text = `${previousBlock.text}\n${text}`;
        } else {
          promptContent.push({ type: "text", text });
        }
        lastPromptContentWasUserText = true;
        parts.push({ type: "text", text });
      }
      continue;
    }
    lastPromptContentWasUserText = false;

    if (item.type === "image") {
      const explicitName = item.name?.trim();
      const image = parseImageDataUrl(item.url);
      let replayUrl = item.url;
      let stagedFileName: string | undefined;
      if (image && options?.owner) {
        const bytes = Buffer.from(image.data, "base64");
        if (bytes.byteLength > 0) {
          const staged = await stageTurnInputAttachment({
            type: "localImage",
            data: bytes,
            ...(explicitName ? { name: explicitName } : {}),
            mimeType: image.mimeType,
          }, options.owner);
          replayUrl = toTranscriptImageProtocolUrl(pathToFileURL(staged.path).toString());
          stagedFileName = path.basename(staged.path);
        }
      }
      const annotationName = explicitName
        || (!hasPromptText || unviewable ? stagedFileName ?? "image.png" : undefined);
      if (unviewable && annotationName) {
        promptContent.push({ type: "text", text: formatAcpUnviewableImageNotice(annotationName) });
      } else if (annotationName) {
        promptContent.push({ type: "text", text: `Attached image filename: ${annotationName}` });
      }
      parts.push({ type: "image", ...(annotationName ? { alt: annotationName } : {}), url: replayUrl });
      if (image) {
        if (sendsImageBlocks) {
          promptContent.push({
            type: "image",
            mimeType: image.mimeType,
            data: image.data,
          });
        }
      } else if (!unviewable) {
        promptContent.push({ type: "text", text: ACP_UNSENT_IMAGE_PLACEHOLDER });
      }
      continue;
    }

    if (item.type === "file") {
      const text = `[File attachment: ${item.name}]`;
      promptContent.push({ type: "text", text });
      parts.push({
        type: "file",
        name: item.name,
        mimeType: item.mimeType,
        sizeBytes: item.sizeBytes,
      });
      continue;
    }

    if (item.type === "localFile") {
      const text = formatAcpLocalFileReference(item);
      promptContent.push({ type: "text", text });
      parts.push({ type: "text", text });
      continue;
    }

    if (item.type === "skill") {
      const text = `[Skill: ${item.name} (${item.path})]`;
      promptContent.push({ type: "text", text });
      parts.push({ type: "text", text });
      continue;
    }

    const explicitName = item.name?.trim();
    const fileName = explicitName || path.basename(item.path);
    const alreadyOwnedAsset = Boolean(options?.owner && isThreadAssetPath(item.path, options.owner));
    const imagePath = options?.owner
      ? (await stageLocalTurnInputAttachment(item, {
          owner: options.owner,
          privateStorageRoots: options.privateStorageRoots,
        })).path
      : item.path;
    const namesImage = explicitName || !alreadyOwnedAsset || !hasPromptText || unviewable;
    if (namesImage) {
      promptContent.push({
        type: "text",
        text: unviewable ? formatAcpUnviewableImageNotice(fileName) : formatAcpLocalImageLine(fileName),
      });
    }
    // Record the image itself, as the inline-image branch does. A text
    // placeholder here was all a reopened thread could show.
    parts.push({
      type: "image",
      ...(namesImage ? { alt: fileName } : {}),
      url: toTranscriptImageProtocolUrl(pathToFileURL(imagePath).toString()),
    });
    const fileInfo = await stat(imagePath);
    if (
      !fileInfo.isFile()
      || fileInfo.size > MAX_TURN_INPUT_ATTACHMENT_BYTES
    ) {
      throw new Error(`Invalid local image attachment: ${fileName}`);
    }
    const data = await readFile(imagePath);
    const mimeType =
      detectLocalImageMimeType(data)
      ?? (alreadyOwnedAsset ? inferOwnedImageMimeTypeFromPath(imagePath) : undefined);
    if (!mimeType) {
      throw new Error(`Unsupported local image attachment: ${fileName}`);
    }
    if (sendsImageBlocks) {
      promptContent.push({
        type: "image",
        mimeType,
        data: data.toString("base64"),
      });
    }
  }

  if (promptContent.length === 0 && parts.length === 0) {
    return undefined;
  }

  return {
    prompt: parts
      .filter((part): part is Extract<AppServerThreadMessagePart, { type: "text" }> =>
        part.type === "text",
      )
      .map((part) => part.text)
      .join("\n"),
    promptContent,
    parts,
  };
}

function detectLocalImageMimeType(data: Buffer): string | undefined {
  if (
    data.byteLength >= 8
    && data.subarray(0, 8).equals(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    )
  ) {
    return "image/png";
  }
  if (
    data.byteLength >= 3
    && data[0] === 0xff
    && data[1] === 0xd8
    && data[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    data.byteLength >= 6
    && (data.subarray(0, 6).toString("ascii") === "GIF87a"
      || data.subarray(0, 6).toString("ascii") === "GIF89a")
  ) {
    return "image/gif";
  }
  if (
    data.byteLength >= 12
    && data.subarray(0, 4).toString("ascii") === "RIFF"
    && data.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return undefined;
}

function inferOwnedImageMimeTypeFromPath(imagePath: string): string | undefined {
  switch (path.extname(imagePath).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    default:
      return undefined;
  }
}

/** Exported for its round-trip property test. */
export function formatAcpLocalFileReference(
  item: Extract<AppServerTurnInputItem, { type: "localFile" }>,
): string {
  const fileName = item.name?.trim() || path.basename(item.path);
  const metadata = [
    item.mimeType ? `Type: ${item.mimeType}` : undefined,
    typeof item.sizeBytes === "number"
      ? `Size: ${formatAcpByteSize(item.sizeBytes)}`
      : undefined,
  ].filter((value): value is string => Boolean(value));
  const reference = metadata.length > 0
    ? `[Local file reference: ${fileName} (${item.path}) | ${metadata.join(" | ")}]`
    : `[Local file reference: ${fileName} (${item.path})]`;
  if (!item.textPreview) {
    return reference;
  }
  return [
    reference,
    item.textPreviewTruncated
      ? "Validated text preview (truncated):"
      : "Validated text preview:",
    "<pwragent-local-file-preview>",
    item.textPreview,
    "</pwragent-local-file-preview>",
  ].join("\n");
}

function formatAcpByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${bytes} B`;
}

function parseImageDataUrl(
  url: string,
): { mimeType: string; data: string } | undefined {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=]+)$/iu.exec(
    url,
  );
  if (!match) {
    return undefined;
  }
  return {
    mimeType: match[1],
    data: match[2],
  };
}

export class AcpBackendAdapter {
  private readonly acpAgentStore?: Pick<
    AcpAgentStoreLike,
    "getInstalledAgent" | "listInstalledAgents" | "upsertInstalledAgent"
  >;
  private replayKit?: AcpReplayKit;
  private readonly acpRolloutStore?: NonNullable<AcpBackendAdapterOptions["acpRolloutStore"]>;
  private readonly acpSessionStore?: AcpSessionStoreLike;
  private readonly captureStores: ProtocolCaptureStore[];
  private readonly agentToolMcpServer?: AgentToolMcpServerLike;
  private readonly readJobMonitorCreationPreference?: AcpBackendAdapterOptions["readJobMonitorCreationPreference"];
  private readonly createAcpClient: (agent: AcpInstalledAgentRecord, workspaceCwd?: string) => AcpRuntimeClient;
  private readonly createAcpTransport?: AcpTransportFactory;
  private readonly resolveBaseEnv?: AcpBackendAdapterOptions["resolveBaseEnv"];
  private readonly discoverLocalAcpAgents: LocalAcpDiscovery;
  private readonly isAcpAgentEnabled?: (registryId: string) => boolean;
  private readonly resolveProviderDependencyFingerprint?: (
    registryId: string,
  ) => string | undefined;
  private readonly resolveMcpConnectionServers?: AcpBackendAdapterOptions["resolveMcpConnectionServers"];
  private readonly managedMcpGatewayAvailable: boolean;
  private readonly emit: (event: AgentEvent) => Promise<void>;
  private readonly handleServerRequest: AcpBackendAdapterOptions["handleServerRequest"];
  private readonly schedules = new Map<string, { client: AcpRuntimeClient; view: ScheduleView }>();
  private readonly awaitedGrokWakes = new Map<string, AcpRuntimeClient>();
  private readonly acpClients = new Map<AcpClientSlot, AcpClientEntry>();
  // Also records the target of an unconfirmed load. A failed load can have
  // opened a worker, so the target must be released before any other load.
  private readonly multiSlotSessionOwners = new Map<string, AcpClientEntry>();
  private readonly multiSlotTransfers = new Set<string>();
  // Includes clients still initializing and clients whose disposal failed.
  private readonly ownedAcpClients = new Map<AcpClientEntry, AcpBackendId>();
  private readonly clientOwnerIds = new WeakMap<AcpRuntimeClient, number>();
  private nextClientOwnerId = 0;
  private readonly projectedReplayCache = new Map<string, CachedProjectedReplay>();
  private readonly antigravityBrainReader = new AntigravityBrainTranscriptReader();
  private readonly ephemeralRuns = new Set<AcpEphemeralRun>();
  private readonly environmentClients = new Map<string, AcpEnvironmentClient>();
  // Antigravity and Grok sessions whose launch (access, command and setup
  // variables) matches share one process, keyed by backend and launch identity.
  private readonly environmentFronts = new Map<string, AcpClientEntry>();
  private readonly environmentClientLocks = new PerKeyAsyncLock();
  // A non-loadable ACP session belongs to the process that created it. Launch
  // selection may replace the current client, but these owners must remain
  // addressable until adapter shutdown so later turns keep using that process.
  private readonly retainedAcpClients = new Map<
    AcpBackendId,
    Set<AcpClientEntry>
  >();
  private readonly acpClientResolutions = new Map<
    AcpClientSlot,
    Promise<AcpRuntimeClient>
  >();
  private readonly liveToolUpdateResolver = new AcpLiveToolUpdateResolver();
  private readonly modelRetryTracker = new AcpModelRetryTracker();
  private readonly liveNotificationFingerprints = new Map<string, string>();
  private readonly emittedCompactedItemKeys = new Set<string>();
  /** Each agent's account; its limits live in `planLimits`, keyed by backend. */
  private readonly providerStatuses = new Map<AcpBackendId, Pick<AcpProviderStatus, "account">>();
  private readonly planLimits: PlanLimitStore;
  private readonly quotaHolds: AcpQuotaHolds;
  private readonly ownsPlanLimits: boolean;
  private readonly unsubscribePlanLimits: () => void;
  private readonly providerStatusRefreshAttempts = new Map<AcpBackendId, number>();
  private readonly providerStatusRefreshes = new Map<AcpBackendId, Promise<void>>();
  private antigravityUsageSelection?: { identity: string; cancellation: AbortController };
  private readonly antigravityUsageProbes = new Set<Promise<AcpProviderStatus | undefined>>();
  private readonly grokUpdateChecker?: typeof checkGrokCliUpdate;
  private readonly grokUpdateRefreshes = new Map<AcpBackendId, Promise<void>>();
  private readonly runtimeCapabilityProbe?: AcpRuntimeCapabilityProbe;
  private readonly pendingCapabilityProbes = new Map<AcpBackendId, { agent: AcpInstalledAgentRecord; catalogDrift: boolean }>();
  private readonly capabilityProbeShutdown = new AbortController();
  private nextAntigravityCatalogProbeAt = 0;
  private probingAntigravity = false;
  private lastAntigravityCatalogGap?: string;
  private deferredCatalogProbe?: NodeJS.Timeout;
  private deferredUnknownModel = false;
  private antigravityCatalogRevision = 0;
  private backgroundCapabilityProbe?: Promise<void>;
  private closed = false;
  private closePromise?: Promise<void>;
  private readonly closeTimeoutMs: number;
  private readonly liveTurnUsage = new Map<string, AcpLiveTurnUsage>();
  private readonly subAgentSessionKeysByClient = new Map<AcpRuntimeClient, Set<string>>();
  private readonly subAgentSessions = new Map<
    string,
    {
      backend: AcpBackendId;
      sessionId: string;
      client?: AcpRuntimeClient;
      tracker: AcpSubAgentTracker;
      recordedKeys: Map<string, string>;
      /** Each running sub-agent's step line as last published, by monitor id. */
      publishedActivities: ReadonlyMap<string, string>;
      /** The tracker's activity revision those lines were published at. */
      publishedActivityRevision: number;
      lastTurnId?: string;
      flushTimer?: ReturnType<typeof setTimeout>;
      flushChain: Promise<void>;
      consecutiveFlushFailures: number;
    }
  >();
  // Last context fill sent per session this turn. Grok repeats the same
  // count on every streamed update, so this keeps one emit per change.
  private readonly liveContextWindows = new Map<
    string,
    {
      usedTokens: unknown;
      modelContextWindow: unknown;
      costAmount?: number;
      costCurrency?: string;
      turnId?: string;
      source?: "compaction" | "session";
    }
  >();
  private localAcpAgentsRevision = 0;
  private localAcpAgentsPromise?: Promise<AcpInstalledAgentRecord[]>;
  private localAgentSnapshot: AcpInstalledAgentRecord[] = [];
  private readonly invalidatedProviderRegistryIds = new Set<string>();
  private openCodeConfigGeneration = 0;
  /** The config last resolved for OpenCode, for the generation it was resolved in. */
  private openCodeLaunchConfig?: { generation: number; config: OpenCodeConfigDocument | undefined };
  /** The resolve in flight for the image decision, shared by every caller of its generation. */
  private openCodeConfigResolve?: { generation: number; promise: Promise<void> };
  /** When the last shared resolve failed, so a background refresh can retry after a pause. */
  private openCodeConfigFailure?: { generation: number; at: number };
  /** The config generation whose resolve will tell windows to read the model options again. */
  private openCodeConfigRefreshGeneration?: number;

  /**
   * Resolves OpenCode's provider config for a launch and keeps the document,
   * so a turn can read the modalities and context limits the running OpenCode was given.
   */
  private readonly recordOpenCodeRuntimeConfig = async (
    executionMode?: ThreadExecutionMode,
  ): Promise<OpenCodeRuntimeConfig | undefined> => {
    const generation = this.openCodeConfigGeneration;
    const resolved = await this.options.resolveOpenCodeRuntimeConfig?.(
      executionMode ? { executionMode } : undefined,
    );
    if (generation === this.openCodeConfigGeneration) {
      this.openCodeLaunchConfig = { generation, config: resolved?.config };
    }
    return resolved;
  };

  constructor(private readonly options: AcpBackendAdapterOptions) {
    this.quotaHolds = new AcpQuotaHolds(({ backend, account, entered }) => {
      if (account !== options.resolveQuotaAccountKey?.(backend)) return;
      if (entered) options.onQuotaHoldEntered?.(backend);
      this.publishQuotaHoldStatus(backend);
    }, options.quotaHoldStorage, (error) => {
      acpBackendAdapterLog.warn("Could not access ACP quota deadlines", { error: String(error) });
    });
    this.ownsPlanLimits = !options.planLimits;
    this.planLimits = options.planLimits ?? new PlanLimitStore();
    // A summary hides a window once it resets; tell listeners when it does.
    this.unsubscribePlanLimits = this.planLimits.subscribe((provider) => {
      if (!isAcpBackendId(provider) || !this.providerStatuses.has(provider)) return;
      void this.emit({
        backend: provider,
        notification: { method: "backend/providerStatus/updated", params: { backend: provider } },
      }).catch((error: unknown) => {
        acpBackendAdapterLog.debug("acp_provider_status_expiry_unreported", {
          backend: provider,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });
    this.captureStores = options.captureStores;
    this.agentToolMcpServer = options.agentToolMcpServer;
    this.readJobMonitorCreationPreference = options.readJobMonitorCreationPreference;
    this.emit = options.emit;
    this.handleServerRequest = options.handleServerRequest;
    this.resolveMcpConnectionServers = options.resolveMcpConnectionServers;
    this.managedMcpGatewayAvailable = options.managedMcpGatewayAvailable === true;
    this.closeTimeoutMs = options.closeTimeoutMs ?? ACP_CLOSE_TIMEOUT_MS;
    this.grokUpdateChecker = options.checkGrokCliUpdate === null
      ? undefined
      : options.checkGrokCliUpdate
        ?? (isAppStateInitialized()
            && !grokUpdateChecksDisabled({ isPackaged: app?.isPackaged === true })
          ? checkGrokCliUpdate
          : undefined);
    this.runtimeCapabilityProbe = options.probeAcpRuntimeCapabilities === null
      ? undefined
      : options.probeAcpRuntimeCapabilities
        ?? (isAppStateInitialized()
          ? async (agent, canProbe, signal) => {
              const cwd = await ensureAcpRuntimeDiscoveryWorkspace();
              return canProbe()
                ? await refreshAcpRuntimeCapabilities(agent, cwd, undefined, {
                    signal,
                    ...(this.resolveBaseEnv ? { resolveBaseEnv: this.resolveBaseEnv } : {}),
                    ...this.providerEnvTransportOptions(agent.backendId, false),
                    providerEnvRevision: this.options.providerEnvRevision?.(agent.backendId),
                    ...(this.options.resolveOpenCodeRuntimeConfig
                      ? {
                          resolveOpenCodeRuntimeConfig: () => this.recordOpenCodeRuntimeConfig(
                            this.options.runtimePolicy?.executionModes[0] ?? "default",
                          ),
                        }
                      : {}),
                    ...(agent.backendId === "acp:opencode" && this.options.runtimePolicy
                      ? { enforceOpenCodeRuntimeConfig: true }
                      : {}),
                  })
                : agent;
            }
          : undefined);
    this.acpAgentStore =
      options.acpAgentStore === null
        ? undefined
        : options.acpAgentStore ??
          (isAppStateInitialized()
            ? createAcpAgentStorage()
            : undefined);
    this.acpSessionStore =
      options.acpSessionStore === null
        ? undefined
        : options.acpSessionStore ??
          (isAppStateInitialized()
            ? createAcpSessionStorage()
            : undefined);
    this.acpRolloutStore =
      options.acpRolloutStore === null
        ? undefined
        : options.acpRolloutStore ??
          (isAppStateInitialized()
            ? new AcpRolloutStore(resolveDefaultAcpRolloutRoot())
            : undefined);
    this.discoverLocalAcpAgents = options.discoverLocalAcpAgents;
    this.isAcpAgentEnabled = options.isAcpAgentEnabled;
    this.resolveProviderDependencyFingerprint =
      options.resolveProviderDependencyFingerprint;
    this.createAcpTransport = options.createAcpTransport;
    this.resolveBaseEnv = options.resolveBaseEnv;
    this.createAcpClient = (agent, workspaceCwd) => {
      if (this.closed) throw new Error("ACP backend adapter is closed");
      options.assertOwnerAdmission?.();
      return options.createAcpClient?.(agent) ?? this.createDefaultClient(agent, workspaceCwd);
    };
    this.quotaHolds.restore();
  }

  async describeInstalledBackends(refreshAntigravityQuota = false): Promise<BackendSummary[]> {
    const installedAgents = await this.listAvailableAgents();
    const enabledAgents = installedAgents
      .filter((agent) =>
        this.isAcpAgentEnabled
          ? this.isAcpAgentEnabled(agent.registryId)
          : true,
      );
    if (!enabledAgents.some((agent) => agent.registryId === "antigravity")) {
      this.invalidateAntigravityQuota();
    }
    const summaries: BackendSummary[] = [];
    for (const agent of enabledAgents) {
      const summary = describeInstalledAcpBackend(agent, this.options.runtimePolicy);
      if (agent.registryId === "antigravity") {
        const refresh = this.updateAntigravityQuotaSelection(agent, summary.available, refreshAntigravityQuota);
        if (refresh) {
          const selection = this.antigravityUsageSelection;
          await refresh;
          if (this.closed) return [];
          if (selection !== this.antigravityUsageSelection) return await this.describeInstalledBackends();
        }
      } else if (agent.registryId === "grok" && summary.available) {
        this.refreshGrokProviderStatusInBackground(agent.backendId);
      }
      const providerStatus = agent.registryId === "antigravity" || (agent.registryId === "grok" && summary.available)
        ? this.providerStatuses.get(agent.backendId)
        : undefined;
      const reading = providerStatus && this.planLimits.snapshot(agent.backendId);
      const withStatus = providerStatus
        ? {
            ...summary,
            account: providerStatus.account,
            rateLimits: reading?.limits,
            rateLimitsObservedAt: reading?.observedAt,
            rateLimitsAccountKey: reading?.account,
          }
        : summary;
      const account = this.options.resolveQuotaAccountKey?.(agent.backendId);
      const openCodeCatalog = agent.registryId === "opencode"
        ? this.options.resolveOpenCodeCatalogSummary?.()
        : undefined;
      const withCustomModels = this.withCustomModels(agent.backendId, agent.registryId === "opencode"
        ? filterOpenCodeLaunchpadOptions(
            withStatus.launchpadOptions,
            openCodeCatalog?.excludedProviderIds,
            openCodeCatalog?.outpostModels,
            openCodeCatalog?.unproxiedProviderIds,
          )
        : withStatus.launchpadOptions);
      const launchpadOptions = agent.registryId === "opencode"
        ? this.withOpenCodeImageSupport(agent.backendId, withCustomModels)
        : withCustomModels;
      summaries.push({
        ...withStatus,
        launchpadOptions,
        ...this.quotaHolds.summary(agent.backendId, account),
        ...(openCodeCatalog?.openCodeModelProviders.length
          ? { openCodeModelProviders: openCodeCatalog.openCodeModelProviders }
          : {}),
        ...(openCodeCatalog?.openCodeSkippedKeys.length
          ? { openCodeSkippedKeys: openCodeCatalog.openCodeSkippedKeys }
          : {}),
      });
    }
    return summaries;
  }

  private refreshGrokUpdateStatusInBackground(
    agent: AcpInstalledAgentRecord,
  ): void {
    if (isPwrAgentOwnedGrokRuntime(agent)) {
      // Managed and bundled PwrAgent builds follow the verified GitHub release
      // feed. The vendor updater follows a different channel and must not
      // decorate these runtimes with an unrelated update notice.
      return;
    }
    const checker = this.grokUpdateChecker;
    const command = agent.activeCommand ?? agent.launchDescriptor?.command;
    const previous =
      agent.updateCommand === command
      && agent.version === agent.update?.currentVersion
        ? agent.update
        : undefined;
    if (
      !checker
      || !command
      || this.closed
      || this.grokUpdateRefreshes.has(agent.backendId)
      || !shouldCheckGrokCliUpdate({
        command,
        installedVersion: agent.version,
        now: Date.now(),
        previous,
        previousCommand: agent.updateCommand,
      })
    ) {
      return;
    }

    const refresh = checker(command, {
      installedVersion: agent.version,
      previous,
    })
      .then(async (update) => {
        if (this.closed) return;
        const current = this.acpAgentStore?.getInstalledAgent(agent.backendId)
          ?? agent;
        const currentCommand =
          current.activeCommand ?? current.launchDescriptor?.command;
        if (
          currentCommand !== command
          || current.version !== agent.version
        ) {
          return;
        }
        const mergedUpdate = preserveGrokUpdateAcknowledgement(
          current.update,
          update,
        );
        this.acpAgentStore?.upsertInstalledAgent({
          ...current,
          ...(mergedUpdate.status !== "failed"
            && mergedUpdate.currentVersion !== "unknown"
            ? { version: mergedUpdate.currentVersion }
            : {}),
          update: mergedUpdate,
          updateCommand: command,
        });
        await this.emit({
          backend: agent.backendId,
          notification: {
            method: "backend/acpUpdateStatus/updated",
            params: { backend: agent.backendId },
          },
        });
      })
      .catch((error) => {
        acpBackendAdapterLog.debug("grok_update_check_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        if (this.grokUpdateRefreshes.get(agent.backendId) === refresh) {
          this.grokUpdateRefreshes.delete(agent.backendId);
        }
      });
    this.grokUpdateRefreshes.set(agent.backendId, refresh);
  }

  private refreshGrokProviderStatusInBackground(backend: AcpBackendId): void {
    const owner = this.acpClients.get(backend);
    if (!owner) return;
    const isCurrent = () => this.acpClients.get(backend) === owner;
    this.refreshProviderStatusInBackground(backend, async () => {
      const client = await owner.promise;
      if (this.closed || !isCurrent()) return undefined;
      return await client.readProviderStatus?.();
    }, isCurrent);
  }

  private updateAntigravityQuotaSelection(
    agent: AcpInstalledAgentRecord,
    available: boolean,
    refresh: boolean,
  ): Promise<void> | undefined {
    if (this.closed) return;
    const selected = recoverLegacyAntigravitySelection(agent);
    const launch = selected.launchDescriptor;
    if (
      !available
      || !launch
      || !this.isRuntimeSelectionCurrent(agent)
      || !hasConfirmedAntigravityAccess(agent)
    ) {
      this.invalidateAntigravityQuota();
      return;
    }
    const identity = acpAgentLaunchIdentity(selected);
    if (this.antigravityUsageSelection?.identity !== identity) {
      this.invalidateAntigravityQuota();
      this.antigravityUsageSelection = { identity, cancellation: new AbortController() };
    }
    if (!refresh) return;
    const pending = this.providerStatusRefreshes.get(agent.backendId);
    if (pending) return pending;
    const { signal } = this.antigravityUsageSelection.cancellation;
    const started = this.refreshProviderStatus(
      agent.backendId, () => this.probeAntigravityQuota(launch, signal), () => !signal.aborted,
    );
    this.trackProviderStatusRefresh(agent.backendId, started);
    return started;
  }

  private invalidateAntigravityQuota(): void {
    if (!this.antigravityUsageSelection) return;
    this.antigravityUsageSelection.cancellation.abort();
    this.antigravityUsageSelection = undefined;
    this.providerStatuses.delete("acp:antigravity");
    this.planLimits.forget("acp:antigravity");
  }

  private async probeAntigravityQuota(
    launch: AcpLaunchDescriptor,
    signal: AbortSignal,
  ): Promise<AcpProviderStatus | undefined> {
    const baseEnv = (await this.resolveBaseEnv?.()) ?? await resolveHostSpawnEnv();
    const billingRevision = getAntigravityBillingDetector().getSessionRevision();
    const probe = withAntigravityUsageCooldown((onStarted) => (
      (this.options.readAntigravityUsage ?? readAntigravityUsage)(launch, signal, {
        baseEnv,
        onStarted,
        onRawPayload: (payload) => {
          getAntigravityBillingDetector().observeUsagePayload(payload, {
            commandIdentity: launch.command,
            env: { ...baseEnv, ...launch.env },
            expectedSessionRevision: billingRevision,
          });
        },
      })
    ), this.options.antigravityUsageRoot, Date.now, () => {
      if (signal.aborted) return false;
      this.options.assertOwnerAdmission?.();
      return !signal.aborted;
    });
    this.antigravityUsageProbes.add(probe);
    try {
      return await probe;
    } finally {
      this.antigravityUsageProbes.delete(probe);
    }
  }

  private refreshProviderStatusInBackground(
    backend: AcpBackendId,
    read: () => Promise<AcpProviderStatus | undefined>,
    isCurrent: () => boolean,
  ): void {
    if (
      this.closed
      || this.providerStatusRefreshes.has(backend)
    ) {
      return;
    }
    const now = Date.now();
    const lastAttempt = this.providerStatusRefreshAttempts.get(backend);
    if (
      lastAttempt !== undefined
      && now - lastAttempt < ACP_PROVIDER_STATUS_CACHE_TTL_MS
    ) {
      return;
    }
    this.providerStatusRefreshAttempts.set(backend, now);
    this.trackProviderStatusRefresh(backend, this.refreshProviderStatus(backend, read, isCurrent));
  }

  private trackProviderStatusRefresh(backend: AcpBackendId, refreshPromise: Promise<void>): void {
    this.providerStatusRefreshes.set(backend, refreshPromise);
    void refreshPromise.finally(() => {
      if (this.providerStatusRefreshes.get(backend) === refreshPromise) {
        this.providerStatusRefreshes.delete(backend);
      }
    });
  }

  private async refreshProviderStatus(
    backend: AcpBackendId,
    read: () => Promise<AcpProviderStatus | undefined>,
    isCurrent: () => boolean,
  ): Promise<void> {
    try {
      // Reads for the current selection run one at a time.
      const antigravity = backend === "acp:antigravity";
      const account = antigravity ? this.options.resolveAntigravityUsageAccountKey?.() : undefined;
      const held = antigravity ? this.quotaHolds.snapshot(backend, account) : [];
      const signIn = this.quotaHolds.signIn(backend);
      let since = this.planLimits.mark(backend);
      const providerStatus = await read();
      if (!providerStatus || this.closed || !isCurrent()) {
        return;
      }
      this.providerStatuses.set(backend, { account: providerStatus.account });
      // Quota buckets from a previous account must not fill gaps in this read.
      // This also covers adding or removing an explicit account group.
      const previous = antigravity ? this.planLimits.snapshot(backend) : undefined;
      if (previous?.limits.length && previous.account !== account) {
        this.planLimits.clear(backend);
        since = this.planLimits.mark(backend);
      }
      // A new plan changes the allowance and clears the limits; this reading
      // is the first of the new plan's.
      if (this.planLimits.setAccount(backend, { plan: providerStatus.account?.planType })) {
        since = this.planLimits.mark(backend);
      }
      this.planLimits.record(backend, {
        limits: providerStatus.rateLimits ?? [], since, precise: true, dated: true,
        ...(antigravity ? { account, complete: true } : {}),
      });
      if (held.length) {
        const recovered = recoveredAntigravityQuotaPools(providerStatus.rateLimits ?? [], providerStatus.incompleteQuotaPools);
        const keepLegacyPool = recovered.size === 1
          ? (recovered.has("gemini") ? "claude-gpt" : "gemini")
          : undefined;
        const cleared = held.filter(row => recovered.has(row.pool) || (row.pool === undefined && keepLegacyPool));
        this.quotaHolds.clear(backend, account, cleared, signIn, keepLegacyPool);
      }
      await this.emit({
        backend,
        notification: {
          method: "backend/providerStatus/updated",
          params: { backend },
        },
      });
    } catch (error) {
      acpBackendAdapterLog.debug("acp_provider_status_unavailable", {
        backend,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * The account limits an enabled agent last reported, as a Usage Activity
   * reading. Grok and Antigravity report no account identity here, so
   * their readings stay with the instance unless an account group is configured.
   */
  limitObservation(backend: AcpBackendId): UsageLimitObservation | undefined {
    const reading = this.planLimits.snapshot(backend);
    const observedAt = reading?.observedAt;
    const provider = usageLimitProviderForBackend(backend);
    if (!provider || !reading?.limits.length || observedAt === undefined
      || (this.isAcpAgentEnabled && !this.isAcpAgentEnabled(backend.slice("acp:".length)))) return undefined;
    return {
      observedAt,
      provider,
      ...(reading.account !== undefined ? { accountKey: reading.account } : {}),
      planType: reading.plan,
      limits: reading.limits.map((limit) => ({
        name: limit.name, limitId: limit.limitId, usedPercent: limit.usedPercent,
        resetAt: limit.resetAt, windowMinutes: limit.windowMinutes,
      })),
    };
  }

  invalidateLocalAgentDiscovery(): void {
    this.localAcpAgentsRevision += 1;
    this.localAcpAgentsPromise = undefined;
  }

  invalidateRuntimeSelections(registryIds: readonly string[]): void {
    this.invalidateLocalAgentDiscovery();
    for (const registryId of registryIds) {
      this.invalidatedProviderRegistryIds.add(registryId);
    }
    if (registryIds.includes("antigravity")) this.invalidateAntigravityQuota();
  }

  /**
   * Mark staged OpenCode third-party provider / API key configuration stale so
   * the next idle OpenCode client lookup replaces the pooled process with a
   * freshly staged `opencode.json` and secret environment, and trigger a
   * background capability re-probe when OpenCode is installed so newly added
   * or synced providers (such as Outpost model proxies) surface immediately.
   */
  invalidateOpenCodeRuntimeConfig(): void {
    this.openCodeConfigGeneration += 1;
    if (!this.options.runtimePolicy) return;
    const agent = this.getInstalledAgent("acp:opencode");
    if (
      agent
      && agent.installStatus === "installed"
      && agent.launchDescriptor
      && (this.isAcpAgentEnabled?.(agent.registryId) ?? true)
    ) {
      this.probeChangedRuntimesInBackground([agent], true);
    }
  }

  private clientLaunchIdentity(agent: AcpInstalledAgentRecord): string {
    const base = acpAgentLaunchIdentity(agent);
    // A saved Settings environment or a rotated vault key changes the
    // identity, so the next idle lookup replaces the pooled process.
    const envRevision = this.options.providerEnvRevision?.(agent.backendId);
    const withEnv = envRevision ? `${base}#env:${envRevision}` : base;
    if (agent.backendId !== "acp:opencode") {
      return withEnv;
    }
    const mode = openCodeOutpostProcessModes.get(agent);
    const withMode = mode ? `${withEnv}#opencode-mode:${mode}` : withEnv;
    return `${withMode}#opencode-cfg:${this.openCodeConfigGeneration}`;
  }

  async archiveCleanupBackendIds(): Promise<AcpBackendId[]> {
    return [...new Set([
      ...(await this.listAvailableAgents()).map((agent) => agent.backendId),
      ...this.acpSessionStore?.listBackendIds?.() ?? [],
    ])];
  }

  listSessions(
    backendId: AcpBackendId,
    options?: { archived?: boolean },
  ): AcpSessionMetadata[] {
    return this.acpSessionStore?.listSessions(backendId, options) ?? [];
  }

  /** The profile's complete local membership, independent of installed agents. */
  listAllSessions(): AcpSessionMetadata[] | undefined {
    return this.acpSessionStore?.listAllSessions?.();
  }

  listInventorySessions(options?: { archived?: boolean }): AcpSessionInventoryGroup[] | undefined {
    return this.acpSessionStore?.listInventorySessions?.(options);
  }

  /**
   * Checkout users for archive cleanup. A hidden helper session (thread
   * naming, command discovery, a managed review) takes its parent's cwd and
   * is never archived, so a stored one would hold that checkout forever. It
   * counts only while its owning process is running a turn or operation.
   * The cursor still follows the stored rows, so filtering cannot end paging.
   */
  listArchiveCleanupSessionsPage(backendId: AcpBackendId, params: {
    archived: boolean; after?: string; limit: number;
  }): { sessions: AcpSessionMetadata[]; nextCursor?: string } {
    const page = this.acpSessionStore?.listArchiveCleanupSessionsPage
      ? this.acpSessionStore.listArchiveCleanupSessionsPage(backendId, params)
      : this.listStoredArchiveCleanupSessionsPage(backendId, params);
    const sessions = page.sessions.filter((session) => !session.hidden || this.isHiddenSessionLive(backendId, session.sessionId));
    return { sessions, nextCursor: page.nextCursor };
  }

  private listStoredArchiveCleanupSessionsPage(backendId: AcpBackendId, params: {
    archived: boolean; after?: string; limit: number;
  }): { sessions: AcpSessionMetadata[]; nextCursor?: string } {
    // Alternate in-memory stores retain their contract; the shipped SQLite
    // store always uses bounded identity pages.
    const sessions = (this.acpSessionStore?.listSessions(backendId, { archived: params.archived, includeHidden: true }) ?? [])
      .filter((session) => !params.after || session.sessionId > params.after)
      .sort((left, right) => left.sessionId.localeCompare(right.sessionId)).slice(0, params.limit);
    return { sessions, nextCursor: sessions.length === params.limit ? sessions.at(-1)?.sessionId : undefined };
  }

  /** Conservative: any turn or operation on the owning client keeps it live. */
  private isHiddenSessionLive(backend: AcpBackendId, sessionId: string): boolean {
    const owner = this.findSessionOwner(backend, sessionId);
    return owner?.client.hasActiveTurns?.() === true || owner?.client.hasActiveOperations?.() === true;
  }

  getSession(
    backendId: AcpBackendId,
    sessionId: string,
  ): AcpSessionMetadata | undefined {
    const session = this.acpSessionStore?.getSession(backendId, sessionId);
    if (!session) return undefined;
    const executionMode = acpSessionExecutionMode(session);
    return executionMode === session.executionMode ? session : { ...session, executionMode };
  }

  resolveSessionIdForProtocolSessionId(
    backendId: AcpBackendId,
    protocolSessionId: string,
  ): string {
    if (this.acpSessionStore?.getSession(backendId, protocolSessionId)) {
      return protocolSessionId;
    }
    const sessions = this.acpSessionStore?.listSessions?.(backendId) ?? [];
    const match = sessions.find((session) => session.agentSessionId === protocolSessionId);
    return match?.sessionId ?? protocolSessionId;
  }

  /** Best-effort local cleanup when a newly started session fails setup before use. */
  discardFailedSession(backendId: AcpBackendId, sessionId: string): void {
    this.evictProjectedReplay(backendId, sessionId);
    this.acpRolloutStore?.deleteSession?.(backendId, sessionId);
    this.acpSessionStore?.deleteSession?.(backendId, sessionId);
    this.setEnvironmentClient(backendId, sessionId);
    const subAgentKey = `${backendId}:${sessionId}`;
    const subAgentState = this.subAgentSessions.get(subAgentKey);
    if (subAgentState?.flushTimer) {
      clearTimeout(subAgentState.flushTimer);
      subAgentState.flushTimer = undefined;
    }
    this.deleteSubAgentSession(subAgentKey);
    if (usesMultiSlotAccess(backendId, this.options.runtimePolicy)) {
      this.setMultiSlotSessionOwner(backendId, sessionId);
    }
  }

  deleteStoredSession(backendId: AcpBackendId, sessionId: string): void {
    if (!this.acpSessionStore?.deleteSession || !this.acpRolloutStore?.deleteSession) {
      throw new Error("This ACP provider does not support permanent PwrAgent history deletion.");
    }
    this.evictProjectedReplay(backendId, sessionId);
    this.acpRolloutStore.deleteSession(backendId, sessionId);
    this.acpSessionStore.deleteSession(backendId, sessionId);
    this.setEnvironmentClient(backendId, sessionId);
    const subAgentKey = `${backendId}:${sessionId}`;
    const subAgentState = this.subAgentSessions.get(subAgentKey);
    if (subAgentState?.flushTimer) {
      clearTimeout(subAgentState.flushTimer);
      subAgentState.flushTimer = undefined;
    }
    this.deleteSubAgentSession(subAgentKey);
    if (usesMultiSlotAccess(backendId, this.options.runtimePolicy)) {
      this.setMultiSlotSessionOwner(backendId, sessionId);
    }
  }

  /**
   * Delete a session remotely via `session/delete` (or Grok's vendor delete)
   * when supported, then permanently delete PwrAgent's local session and
   * rollout records.
   */
  async deleteSession(backendId: AcpBackendId, sessionId: string): Promise<void> {
    if (!this.acpSessionStore?.deleteSession || !this.acpRolloutStore?.deleteSession) {
      throw new Error("This ACP provider does not support permanent PwrAgent history deletion.");
    }
    const runtimeCapabilities = this.getInstalledAgent(backendId)?.runtimeCapabilities;
    let ownerEntry = this.findSessionOwner(backendId, sessionId);
    const shouldAttemptRemoteDelete =
      Boolean(ownerEntry?.client.deleteSession)
      || acpRuntimeSupportsSessionDelete(runtimeCapabilities)
      || backendId === "acp:grok";
    if (shouldAttemptRemoteDelete && !this.closed) {
      try {
        using lease = ownerEntry
          ? this.leaseClient(ownerEntry.client, ownerEntry, sessionId)
          : await this.acquireClientForSession(backendId, sessionId);
        if (ownerEntry) await ownerEntry.promise;
        else ownerEntry = this.findSessionOwner(backendId, sessionId);
        await lease.client.deleteSession?.(sessionId);
      } catch (error) {
        acpBackendAdapterLog.warn("acp_remote_session_delete_failed", {
          backend: backendId,
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.deleteStoredSession(backendId, sessionId);
    if (ownerEntry) await this.releaseEnvironmentFront(ownerEntry).catch((error: unknown) => {
      this.logEnvironmentReleaseFailure(backendId, error);
    });
  }

  /**
   * Fork an existing ACP session via `session/fork` when advertised by the
   * agent, carrying over primary and additional workspace directories.
   */
  async forkSession(params: {
    backend: AcpBackendId;
    sourceThreadId: string;
    cwd?: string;
    additionalDirectories?: string[];
    title?: string;
    executionMode?: ThreadExecutionMode;
  }): Promise<AcpSessionMetadata> {
    const source = this.getSession(params.backend, params.sourceThreadId);
    if (!source) {
      throw new Error(`ACP session not found: ${params.sourceThreadId}`);
    }
    const executionMode = params.executionMode ?? source.executionMode;
    using lease = await this.acquireClientForSession(params.backend, params.sourceThreadId, params.backend === "acp:antigravity");
    const { client } = lease;
    if (!client.forkSession) {
      throw new Error("Selected ACP backend does not support session/fork.");
    }
    const additionalDirectories = normalizeSessionAdditionalDirectories(
      params.additionalDirectories ?? source.additionalDirectories ?? [],
      params.cwd ?? source.cwd,
    );
    const forked = await client.forkSession({
      sessionId: params.sourceThreadId,
      ...(params.cwd ? { cwd: params.cwd } : source.cwd ? { cwd: source.cwd } : {}),
      ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
      ...(params.title ? { title: params.title } : {}),
      executionMode,
    });
    if (usesMultiSlotAccess(params.backend, this.options.runtimePolicy)) {
      const ownerEntry = this.findSessionOwner(params.backend, params.sourceThreadId);
      if (ownerEntry) {
        this.setMultiSlotSessionOwner(params.backend, forked.sessionId, ownerEntry);
      }
    }
    return forked;
  }

  /**
   * Resume an existing ACP session on its client, preferring `session/resume`
   * when advertised (to avoid full transcript replay) and falling back to
   * `ensureSession` / `session/load`. The client still replays when nothing
   * local holds the session's transcript.
   */
  async resumeSession(
    backend: AcpBackendId,
    sessionId: string,
    options?: Parameters<NonNullable<AcpRuntimeClient["resumeSession"]>>[1],
    selectedClient?: AcpRuntimeClient,
  ): Promise<void> {
    const session = this.getSession(backend, sessionId);
    if (!session) {
      throw new Error(`ACP session not found: ${sessionId}`);
    }
    using lease = selectedClient ? undefined : await this.acquireClientForSession(backend, sessionId, Boolean(options?.additionalDirectories?.length));
    const client = selectedClient ?? lease!.client;
    const runtimeCapabilities = this.getInstalledAgent(backend)?.runtimeCapabilities;
    const additionalDirectories = session.additionalDirectories;
    const mergedOptions = {
      ...(additionalDirectories?.length ? { additionalDirectories } : {}),
      ...options,
    };
    const prefersResume =
      acpRuntimeSupportsSessionResume(runtimeCapabilities)
      || runtimeCapabilities?.protocolGeneration === 2;
    if (
      prefersResume
      && client.resumeSession
      && client.ownsSession?.(sessionId) !== true
    ) {
      await client.resumeSession(session, mergedOptions);
      return;
    }
    await client.ensureSession(session, mergedOptions);
  }

  /**
   * Persist attached secondary directories on `AcpSessionMetadata` (so they
   * survive ACP client restarts) and immediately propagate them to any active
   * ACP client owning the session.
   */
  async syncSessionAdditionalDirectories(
    backend: AcpBackendId,
    sessionId: string,
    additionalDirectories: readonly string[],
  ): Promise<void> {
    const session = this.getSession(backend, sessionId);
    if (!session) {
      return;
    }
    const normalized = normalizeSessionAdditionalDirectories(
      additionalDirectories,
      session.cwd,
    );
    const existing = session.additionalDirectories ?? [];
    const unchanged =
      existing.length === normalized.length
      && existing.every((dir, index) => dir === normalized[index]);
    if (!unchanged) {
      const { additionalDirectories: _previous, ...rest } = session;
      this.upsertSession({
        ...rest,
        ...(normalized.length > 0 ? { additionalDirectories: normalized } : {}),
      });
    }
    const ownerEntry = this.findSessionOwner(backend, sessionId) ?? this.acpClients.get(backend);
    if (!ownerEntry || ownerEntry.client.disconnected || ownerEntry.disposalStarted) {
      return;
    }
    const client = await ownerEntry.promise.catch(() => undefined);
    client?.setSessionAdditionalDirectories?.(sessionId, normalized);
  }

  upsertSession(session: AcpSessionMetadata): void {
    this.evictProjectedReplay(session.backendId, session.sessionId);
    this.acpSessionStore?.upsertSession?.(session);
  }

  async moveAntigravitySession(
    sessionId: string,
    executionMode: ThreadExecutionMode,
    nativeMode?: string,
  ): Promise<void> {
    const backend = "acp:antigravity";
    await this.environmentClientLocks.run(JSON.stringify([backend, sessionId]), async () => {
      const session = this.getSession(backend, sessionId);
      if (!session) throw new Error(`ACP session not found: ${sessionId}`);
      if (session.archivedAt) throw new Error("Restore the Antigravity thread before changing its access.");
      const targetNativeMode = executionMode === "full-access" ? "default" : (nativeMode ?? "default");
      const loadOptions = {
        antigravityModeSelection: targetNativeMode,
        antigravityModeExplicit: targetNativeMode !== "default",
      };
      using lease = await this.acquireMultiSlotClientForSessionLocked(session, executionMode, loadOptions);
      const target = lease.client;
      if (target.supportsSessionLoad?.() !== true) {
        throw new Error("This Antigravity runtime cannot load the session in another process.");
      }
      await target.loadSession(this.getSession(backend, sessionId) ?? session, loadOptions);
      // Load can refresh native mode and model metadata. Apply access only
      // after the new process has opened the same session.
      this.upsertSession({
        ...(this.getSession(backend, sessionId) ?? session),
        executionMode,
        antigravityFullAccessConfirmed: executionMode === "full-access" ? true : undefined,
      });
    });
  }

  async moveGrokSession(
    sessionId: string,
    executionMode: ThreadExecutionMode,
  ): Promise<void> {
    const backend: AcpBackendId = "acp:grok";
    await this.environmentClientLocks.run(JSON.stringify([backend, sessionId]), async () => {
      const session = this.getSession(backend, sessionId);
      if (!session) throw new Error(`ACP session not found: ${sessionId}`);
      if (session.archivedAt) throw new Error("Restore the Grok thread before changing its access.");
      using lease = await this.acquireMultiSlotClientForSessionLocked(session, executionMode);
      const target = lease.client;
      if (target.supportsSessionLoad?.() !== true) {
        throw new Error("This Grok runtime cannot load the session in another process.");
      }
      await target.loadSession(this.getSession(backend, sessionId) ?? session);
      // Apply access only after the target process has opened the same session.
      const current = this.getSession(backend, sessionId) ?? session;
      this.upsertSession({
        ...current,
        executionMode,
        updatedAt: Math.max(current.updatedAt, Date.now()),
      });
    });
  }

  async moveOpenCodeOutpostSession(
    sessionId: string,
    executionMode: ThreadExecutionMode,
  ): Promise<void> {
    const policy = this.options.runtimePolicy;
    if (!policy) {
      throw new Error("OpenCode execution mode transitions are only managed on an Outpost.");
    }
    if (!policy.executionModes.includes(executionMode)) {
      throw new Error(
        executionMode === "full-access"
          ? "Full access is unavailable on this Outpost."
          : `Execution mode ${executionMode} is unavailable on this Outpost.`,
      );
    }
    const backend: AcpBackendId = "acp:opencode";
    await this.environmentClientLocks.run(JSON.stringify([backend, sessionId]), async () => {
      const session = this.getSession(backend, sessionId);
      if (!session) throw new Error(`ACP session not found: ${sessionId}`);
      if (session.archivedAt) throw new Error("Restore the OpenCode thread before changing its access.");
      using lease = await this.acquireMultiSlotClientForSessionLocked(session, executionMode);
      const target = lease.client;
      if (target.supportsSessionLoad?.() !== true) {
        throw new Error("This OpenCode runtime cannot load the session in another process.");
      }
      await target.loadSession(this.getSession(backend, sessionId) ?? session);
      const current = this.getSession(backend, sessionId) ?? session;
      this.upsertSession({
        ...current,
        executionMode,
        updatedAt: Math.max(current.updatedAt, Date.now()),
      });
    });
  }

  async rebindAntigravityWorkspace(client: AcpRuntimeClient, session: AcpSessionMetadata): Promise<AcpSessionMetadata> {
    return await this.environmentClientLocks.run(JSON.stringify([session.backendId, session.sessionId]), async () => {
      if (client !== this.findSessionOwner("acp:antigravity", session.sessionId)?.client || !client.rebindAntigravityWorkspace) {
        throw new Error("Couldn't open Antigravity in the destination workspace. Try sending the prompt again.");
      }
      this.evictProjectedReplay(session.backendId, session.sessionId);
      const rebound = await client.rebindAntigravityWorkspace(session);
      this.evictProjectedReplay(session.backendId, session.sessionId);
      return rebound;
    });
  }

  worktreeArchiveBlockedReason(backend: AcpBackendId, sessionId: string): string | undefined {
    const session = this.getSession(backend, sessionId);
    if (!session?.archivedAt || (session.status !== "idle" && session.status !== "failed")) return "ACP session is live; the checkout was kept.";
    if (session.requiresAgentSessionRebind
      || this.getInstalledAgent(backend)?.runtimeCapabilities?.agentCapabilities?.loadSession !== true) {
      return "Archived ACP session cannot reload its original identity through session/load; the checkout was kept.";
    }
    const owner = this.findSessionOwner(backend, sessionId);
    if (owner?.client.supportsArchivedSessionRestore?.() === false) {
      return "The running ACP provider does not advertise session/load; the checkout was kept.";
    }
    const canCloseSessionIndividually =
      owner?.client.supportsSessionClose?.() === true
      && typeof owner.client.hasActiveSessionWork === "function";
    const ownerBusy = canCloseSessionIndividually
      ? owner.client.hasActiveSessionWork!(sessionId)
      : owner?.client.hasActiveTurns?.() === true || owner?.client.hasActiveOperations?.() === true;
    if (owner?.leases?.has(sessionId) || ownerBusy) {
      return "An ACP operation is still active on the owning process; the checkout was kept.";
    }
    return undefined;
  }

  assertWorktreeArchiveReleased(backend: AcpBackendId, sessionId: string): void {
    const blocked = this.worktreeArchiveBlockedReason(backend, sessionId);
    if (blocked) throw new Error(blocked);
    const owner = this.findSessionOwner(backend, sessionId);
    if (owner && owner.client.ownsSession?.(sessionId) !== false) {
      throw new Error("ACP session still owns this checkout; the checkout was kept.");
    }
  }

  async prepareWorktreeArchive(backend: AcpBackendId, sessionId: string): Promise<void> {
    const blocked = this.worktreeArchiveBlockedReason(backend, sessionId);
    if (blocked) throw new Error(blocked);
    const owner = this.findSessionOwner(backend, sessionId);
    if (!owner) return;
    if (await owner.client.closeSessionForArchive?.(sessionId)) {
      await this.releaseEnvironmentFront(owner, (routed) => routed !== sessionId);
      return;
    }
    // Older ACP agents have no session/close. Stop their process only when it
    // owns no unarchived sessions, including hidden helpers. Otherwise retain
    // the checkout until a later startup can recover the archived session.
    const live = this.acpSessionStore?.listSessions(backend, { includeHidden: true }) ?? [];
    if (live.some((session) => owner.client.ownsSession?.(session.sessionId) !== false)) {
      throw new Error("ACP session/close is unavailable and the process owns another live session; the checkout was kept.");
    }
    // Remove routing before yielding to process shutdown, so a new session
    // cannot acquire a client whose transport is being closed.
    for (const [slot, entry] of this.acpClients) {
      if (entry === owner) this.acpClients.delete(slot);
    }
    this.retainedAcpClients.get(backend)?.delete(owner);
    for (const sessionId of owner.environmentSessions ?? []) {
      this.setEnvironmentClient(backend, sessionId);
    }
    await this.disposeAcpClient(owner);
  }

  async saveAntigravityArchiveReplay(session: AcpSessionMetadata, archivedAt: number): Promise<boolean> {
    const store = this.acpRolloutStore;
    if (!store || session.backendId !== "acp:antigravity") return false;
    const records = await (store.readUpdatesAsync?.(session) ?? store.readUpdates(session));
    if (!records.some(({ update }) => usesAntigravityProviderHistory(update))) return false;
    if (!store.writeArchiveReplay) {
      throw new Error("The Antigravity archive store is unavailable.");
    }
    if (session.status !== "idle" && session.status !== "failed") {
      throw new Error("Wait for the Antigravity turn to settle before archiving its history.");
    }
    const replay = await withAcpReplayReadScope(
      { caller: "internal-archive", resource: "replay" },
      () => this.readReplay(session.backendId, session.sessionId, { requireProviderReplay: true }),
      { overrideCaller: true },
    );
    const replies = new Set(replay.entries.flatMap((entry) =>
      entry.type === "message" && entry.role === "assistant" && entry.turn?.id ? [entry.turn.id] : [],
    ));
    const { current } = acpWorkspaceHistory(records, antigravityWorkspaceAgentSessionId(session));
    for (const { update } of current) {
      // A successful turn that produced assistant output has only a receipt
      // on disk. A rollout fallback cannot stand in for that body at archive.
      if (update.kind === "turn_finished" && update.pwragentHadAssistantOutput === true
        && typeof update.turnId === "string" && !replies.has(update.turnId)) {
        throw new Error("Antigravity history is incomplete. The thread is still available to retry.");
      }
    }
    if (replay.entries.length === 0 && acpSessionHasConversationHistory(session)) {
      throw new Error("Antigravity history is unavailable. The thread is still available to retry.");
    }
    await store.writeArchiveReplay({ ...session, archivedAt, replay });
    return true;
  }

  async discardAntigravityArchiveReplay(session: AcpSessionMetadata, archivedAt: number): Promise<void> {
    if (session.backendId !== "acp:antigravity") return;
    await this.acpRolloutStore?.deleteArchiveReplay?.({ ...session, archivedAt }).catch((error: unknown) => {
      acpBackendAdapterLog.warn("acp_archive_replay_cleanup_failed", {
        sessionId: session.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  async hasAntigravityArchiveReplay(session: AcpSessionMetadata): Promise<boolean> {
    if (session.backendId !== "acp:antigravity" || !session.archivedAt) return false;
    return await this.acpRolloutStore?.hasArchiveReplay?.({ ...session, archivedAt: session.archivedAt }) ?? false;
  }

  /** A new process avoids retaining an OS cwd handle to the deleted checkout.
   * Load the original protocol id at the original cwd; never create a blank
   * replacement session or edit a provider-owned session file. */
  async restoreWorktreeSession(backend: AcpBackendId, sessionId: string): Promise<void> {
    await this.environmentClientLocks.run(JSON.stringify([backend, sessionId]),
      async () => await this.restoreWorktreeSessionLocked(backend, sessionId));
  }

  private async restoreWorktreeSessionLocked(backend: AcpBackendId, sessionId: string): Promise<void> {
    const session = this.getSession(backend, sessionId);
    if (!session?.archivedAt) throw new Error("Archived ACP session metadata was not found.");
    if (session.requiresAgentSessionRebind) throw new Error("The original ACP session identity is unavailable.");
    const key = JSON.stringify([backend, sessionId]);
    const previous = this.environmentClients.get(key);
    const agent = withAcpProcessAccess(await this.resolveInstalledAgent(backend), session.executionMode, this.options.runtimePolicy);
    const configuredAgent = await this.configureAgentWithSessionEnvironment(agent, previous?.shellEnvironment);
    const client = this.createAcpClient(configuredAgent);
    const entry: AcpClientEntry = {
      client,
      launchIdentity: this.clientLaunchIdentity(configuredAgent),
      promise: Promise.resolve(client),
      supportsSessionLoad: true,
    };
    this.ownedAcpClients.set(entry, backend);
    try {
      entry.promise = (async () => {
        await client.initialize();
        if (this.closed) throw new Error("ACP backend adapter is closed");
        if (client.supportsArchivedSessionRestore?.({ attemptingRestore: true }) !== true) {
          throw new Error("This ACP provider cannot reload the archived session.");
        }
        if (usesMultiSlotAccess(backend, this.options.runtimePolicy)) {
          await this.claimMultiSlotSession(backend, sessionId, entry);
        }
        await client.ensureSession(session);
        if (backend === "acp:antigravity" && session.archivedAt) {
          const archived = await this.acpRolloutStore?.readArchiveReplay?.({ ...session, archivedAt: session.archivedAt });
          if (archived) {
            this.validateRestoredAntigravityReplay(session, archived, client.readReplay(sessionId));
          }
        }
        if (this.closed) throw new Error("ACP backend adapter is closed");
        entry.initialized = true;
        return client;
      })();
      await entry.promise;
      this.setEnvironmentClient(backend, sessionId, { environmentKey: previous?.environmentKey ?? "[]",
        shellEnvironment: previous?.shellEnvironment, entry });
    } catch (error) {
      await this.disposeAcpClient(entry);
      throw error;
    }
    if (!previous?.entry) return;
    if (usesMultiSlotAccess(backend, this.options.runtimePolicy)) {
      // The claim moved this session; other sessions may still use that front.
      await this.releaseEnvironmentFront(previous.entry);
    } else {
      await this.disposeAcpClient(previous.entry);
    }
  }

  persistSyntheticAssistantMessage(params: {
    backend: AcpBackendId;
    messageId: string;
    receivedAt: number;
    sessionId: string;
    source: string;
    text: string;
  }): boolean {
    if (!this.acpRolloutStore) {
      return false;
    }
    this.acpRolloutStore.appendUpdate({
      backendId: params.backend,
      sessionId: params.sessionId,
      receivedAt: params.receivedAt,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: params.text,
        },
        messageId: params.messageId,
        _meta: {
          pwragentSynthetic: true,
          source: params.source,
        },
      },
    });
    const session = this.getSession(params.backend, params.sessionId);
    if (session) {
      this.upsertSession({
        ...session,
        hasConversationHistory: true,
        updatedAt: Math.max(session.updatedAt, params.receivedAt),
      });
    }
    return true;
  }

  getInstalledAgent(backendId: AcpBackendId): AcpInstalledAgentRecord | undefined {
    const agent = this.acpAgentStore?.getInstalledAgent(backendId);
    return agent ? normalizeInstalledAcpAgent(agent) : undefined;
  }

  sessionToThreadSummary(session: AcpSessionMetadata): AppServerThreadSummary {
    const agent = this.getInstalledAgent(session.backendId);
    const capabilities = agent
      ? effectiveAcpAgentCapabilities(agent)
      : undefined;
    const summary = acpSessionToThreadSummary(session, capabilities);
    return this.sessionSupportsJobMonitorControl(session)
      ? { ...summary, jobMonitorCreationControl: true } : summary;
  }

  supportsJobMonitorControl(backend: AcpBackendId, sessionId: string): boolean {
    const session = this.getSession(backend, sessionId);
    return !!session && this.sessionSupportsJobMonitorControl(session);
  }

  private sessionSupportsJobMonitorControl(session: AcpSessionMetadata): boolean {
    return !session.hidden && session.archivedAt === undefined
      && isAgentToolAdvertisedLocally("create_monitor_delegation")
      && this.findSessionOwner(session.backendId, session.sessionId)?.client.supportsJobMonitorControl?.(session.sessionId) === true;
  }

  /**
   * Whether the model a thread's next prompt runs on can view an attached
   * image, from the agent's prompt capabilities, the model's picker option,
   * and for OpenCode the `modalities` in the config PwrAgent stages for it.
   */
  async resolveImageInput(
    backend: AcpBackendId,
    threadId: string,
    model?: string,
    options?: {
      /**
       * Use the config last recorded and never wait for a resolve. A steer
       * goes to the OpenCode process already running, which keeps the config
       * it was launched with until it is replaced.
       */
      useRecordedConfig?: boolean;
    },
  ): Promise<AcpImageInput> {
    const agent = this.getInstalledAgent(backend);
    const session = this.getSession(backend, threadId);
    // The same order `startAcpTurnLocked` reads the session's model in.
    const modelOptionId = findAcpModelConfigOption(agent?.runtimeCapabilities)?.id;
    const configuredModel = modelOptionId ? session?.acpRuntime?.configValues?.[modelOptionId] : undefined;
    const targetModel = model?.trim()
      || (typeof configuredModel === "string" ? configuredModel.trim() : "")
      || (agent ? selectedAcpModel(agent, session) : undefined);
    const modelOption = targetModel
      ? this.getLaunchpadOptions(backend)?.models?.find((option) => option.id === targetModel)
      : undefined;
    let openCodeConfig: OpenCodeConfigDocument | undefined;
    if (backend === "acp:opencode" && targetModel && this.options.resolveOpenCodeRuntimeConfig) {
      if (options?.useRecordedConfig) {
        openCodeConfig = this.openCodeLaunchConfig?.config;
      } else {
        await this.ensureOpenCodeLaunchConfig();
        if (this.openCodeLaunchConfig?.generation === this.openCodeConfigGeneration) {
          openCodeConfig = this.openCodeLaunchConfig.config;
        }
      }
    }
    return resolveAcpImageInput({
      runtimeCapabilities: agent?.runtimeCapabilities,
      model: targetModel,
      modelOption,
      openCodeConfig,
    });
  }

  getLaunchpadOptions(
    backend: AppServerBackendKind,
  ): BackendLaunchpadOptions | undefined {
    if (!isAcpBackendId(backend)) {
      return undefined;
    }
    const agent = this.acpAgentStore?.getInstalledAgent(backend);
    const options = buildAcpLaunchpadOptions(
      agent?.runtimeCapabilities,
      agent?.registryId,
    );
    if (agent?.registryId === "opencode") {
      const catalog = this.options.resolveOpenCodeCatalogSummary?.();
      return this.withOpenCodeImageSupport(
        backend,
        this.withCustomModels(backend, filterOpenCodeLaunchpadOptions(
          options,
          catalog?.excludedProviderIds,
          catalog?.outpostModels,
          catalog?.unproxiedProviderIds,
        )),
      );
    }
    return this.withCustomModels(backend, options);
  }

  /** Add the operator's Settings model IDs after the agent's own catalog. */
  private withCustomModels(
    backend: AcpBackendId,
    options: BackendLaunchpadOptions | undefined,
  ): BackendLaunchpadOptions | undefined {
    const custom = this.options.readCustomModels?.(backend);
    if (!custom?.length) return options;
    return { ...options, models: mergeProviderCustomModels(options?.models, custom) };
  }

  /**
   * Transport options adding the agent's Settings environment. A session or
   * prompt refuses to start when a vault key cannot be used; a capability
   * probe uses the rows that resolved.
   */
  private providerEnvTransportOptions(
    backend: AcpBackendId,
    strict: boolean,
  ): Pick<AcpStdioJsonRpcTransportOptions, "resolveProviderEnvOverlay"> {
    const resolve = this.options.resolveProviderEnvOverlay;
    if (!resolve) return {};
    return {
      resolveProviderEnvOverlay: async () => {
        const resolution = await resolve(backend);
        if (strict && resolution.problems.length) {
          throw new Error(`${backend} environment in Settings: ${resolution.problems[0]}`);
        }
        return wholeProviderEnvOverlay(resolution, (problems) => {
          acpBackendAdapterLog.warn("acp_provider_env_rows_skipped", { backend, problems });
        });
      },
    };
  }

  /**
   * Marks OpenCode's model options with image support from the config it is
   * given. While that config is unknown or stale, the options go out as they
   * are, the config is resolved in the background, and a provider status
   * update tells windows to read the options again.
   */
  private withOpenCodeImageSupport(
    backend: AcpBackendId,
    options: BackendLaunchpadOptions | undefined,
  ): BackendLaunchpadOptions | undefined {
    if (!options?.models?.length) return options;
    const generation = this.openCodeConfigGeneration;
    if (this.openCodeLaunchConfig?.generation !== generation) {
      this.refreshOpenCodeLaunchConfigInBackground(backend, generation);
      return options;
    }
    return { ...options, models: withOpenCodeModelImageSupport(options.models, this.openCodeLaunchConfig.config) };
  }

  private refreshOpenCodeLaunchConfigInBackground(backend: AcpBackendId, generation: number): void {
    if (!this.options.resolveOpenCodeRuntimeConfig) return;
    const failure = this.openCodeConfigFailure?.generation === generation ? this.openCodeConfigFailure : undefined;
    // One refresh per generation, retried once a failed resolve is a
    // minute old so a passing keychain or network error does not leave the
    // options unmarked until Settings changes.
    if (
      this.openCodeConfigRefreshGeneration === generation
      && (!failure || Date.now() - failure.at < OPENCODE_CONFIG_RETRY_MS)
    ) {
      return;
    }
    this.openCodeConfigRefreshGeneration = generation;
    this.openCodeConfigFailure = undefined;
    void this.ensureOpenCodeLaunchConfig()
      .then(async () => {
        if (this.closed || this.openCodeLaunchConfig?.generation !== generation) return;
        await this.emit({
          backend,
          notification: { method: "backend/providerStatus/updated", params: { backend } },
        });
      })
      .catch((error: unknown) => {
        acpBackendAdapterLog.debug("opencode_image_support_refresh_unreported", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  /**
   * Records the current generation's OpenCode config. Concurrent callers of
   * one generation share a single resolve, which reads the keychain, the
   * provider catalogs and local servers. Never rejects.
   */
  private ensureOpenCodeLaunchConfig(): Promise<void> {
    const generation = this.openCodeConfigGeneration;
    if (this.openCodeLaunchConfig?.generation === generation) return Promise.resolve();
    if (this.openCodeConfigResolve?.generation === generation) return this.openCodeConfigResolve.promise;
    const promise = this.recordOpenCodeRuntimeConfig().then(
      () => undefined,
      (error: unknown) => {
        this.openCodeConfigFailure = { generation, at: Date.now() };
        acpBackendAdapterLog.warn("could not resolve OpenCode provider config for image support", {
          error: error instanceof Error ? error.message : String(error),
        });
      },
    ).finally(() => {
      if (this.openCodeConfigResolve?.promise === promise) this.openCodeConfigResolve = undefined;
    });
    this.openCodeConfigResolve = { generation, promise };
    return promise;
  }

  /** Only a loaded, local session can supply this observation. Never start a client. */
  readLastTurnError(backend: AcpBackendId, sessionId: string) {
    const owner = this.findSessionOwner(backend, sessionId) ?? this.acpClients.get(backend);
    if (!owner?.initialized || owner.disposalStarted || owner.client.isSessionLoading?.(sessionId)) return;
    return owner.client.readLastTurnError?.(sessionId);
  }

  async readHistoryTail(backend: AcpBackendId, request: TailRequest): Promise<TailResult> {
    const { threadId, signal } = request;
    signal.throwIfAborted();
    const observation: AcpReplayReadObservation = {
      route: "passive-tail",
      allowProviderWake: false,
      wakeDisposition: "empty-no-session",
      source: "empty-no-session",
      overlayCut: "none",
      overlayCount: 0,
      projectionMode: "none",
      projectionReused: false,
      projectionElapsedMs: 0,
      projectionVisits: 0,
      entries: 0,
      messages: 0,
    };
    const finish = (result: TailResult, outcome?: AcpReplayPassiveOutcome): TailResult => {
      observation.passiveOutcome = outcome ?? (
        result.kind === "page"
          ? "page"
          : result.reason === "denied"
            ? "unavailable-denied"
            : result.reason === "changed"
              ? "unavailable-changed"
              : "unavailable-unsupported"
      );
      this.recordReplayDiagnostic(backend, threadId, observation);
      return result;
    };
    const session = this.getSession(backend, threadId);
    if (!session || session.hidden || request.backend !== backend) {
      return finish({ kind: "unavailable", reason: "denied" }, "unavailable-denied");
    }
    const store = this.acpRolloutStore;
    if (store && !store.passiveSource) {
      return finish({ kind: "unavailable", reason: "unsupported" }, "unavailable-unsupported");
    }
    const workspaceAgentSessionId = antigravityWorkspaceAgentSessionId(session);
    const { cwd, archivedAt } = session;
    const check = (): TailResult | undefined => {
      signal.throwIfAborted();
      const current = this.getSession(backend, threadId);
      if (!current || current.hidden) return { kind: "unavailable", reason: "denied" };
      if (current.cwd !== cwd || current.archivedAt !== archivedAt
        || antigravityWorkspaceAgentSessionId(current) !== workspaceAgentSessionId) {
        return { kind: "unavailable", reason: "changed" };
      }
    };
    if (!this.replayKit) {
      this.replayKit = await loadAcpReplayKit();
      const lost = check();
      if (lost) return finish(lost);
    }
    const source = await store?.passiveSource?.({
      backendId: backend, sessionId: threadId, cwd, workspaceAgentSessionId, replayKit: this.replayKit,
    }, signal);
    const invalid = check();
    if (invalid) return finish(invalid);
    if (store && !source) return finish({ kind: "unavailable", reason: "changed" }, "unavailable-changed");
    const tail: PassiveTail = { source, headItems: request.before || request.at ? undefined : request.items };
    const replay = await this.readReplayFromClient(backend, threadId, {
      allowProviderWake: false,
      tail,
      observation,
    });
    const after = check();
    if (after) return finish(after);
    // Antigravity strips provider-owned assistant messages from rollout.jsonl.
    // When a passive read falls back to rollout instead of warm memory or an
    // archive snapshot, prefer a complete legacy rollout or Antigravity's own
    // `transcript_full.jsonl` merged with local overlays before refusing the window.
    if (backend === "acp:antigravity" && tail.usedRollout
      && (acpSessionHasConversationHistory(session) || source?.hasProviderOnlyHistory)) {
      const localRecords = source?.records?.();
      const localOverlay = localRecords
        ? analyzeAntigravityRolloutRecords(localRecords, workspaceAgentSessionId)
        : undefined;
      if (
        localOverlay
        && isCompleteLegacyAntigravityRollout(localOverlay)
        && replay.entries.length > 0
        && replay.threadStatus === "idle"
      ) {
        return finish(
          replay.pagination.hasPreviousPage
            ? { kind: "unavailable", reason: "unsupported" }
            : replayTail(request, replay.entries),
        );
      }
      const brainTail = await this.tryReadColdAntigravityTail(
        session,
        request,
        source,
        observation,
      );
      const afterBrain = check();
      if (afterBrain) return finish(afterBrain);
      if (brainTail) {
        return finish(brainTail);
      }
      observation.wakeDisposition = "passive-rollout-refused";
      return finish({ kind: "unavailable", reason: "unsupported" }, "unavailable-unsupported");
    }
    return finish(
      replay.pagination.hasPreviousPage
        ? { kind: "unavailable", reason: "unsupported" }
        : replayTail(request, replay.entries),
    );
  }

  async readReplay(
    backend: AcpBackendId,
    sessionId: string,
    options?: {
      allowProviderWake?: boolean;
      includeTurns?: boolean;
      limit?: number;
      before?: string;
      requireProviderReplay?: boolean;
      onFollowingTurn?: (turn: AppServerThreadTurnMetadata | undefined) => void;
    },
  ): Promise<AppServerThreadReplay> {
    const includeTurns = options?.includeTurns !== false;
    const allowProviderWake = options?.allowProviderWake !== false && includeTurns;
    const timing: AcpReplayReadTiming = { startedAt: performance.now() };
    const observation: AcpReplayReadObservation = {
      route: "full-read",
      allowProviderWake,
      wakeDisposition: includeTurns ? "empty-no-session" : "metadata-only",
      source: includeTurns ? "empty-no-session" : "metadata-only",
      overlayCut: "none",
      overlayCount: 0,
      projectionMode: "none",
      projectionReused: false,
      projectionElapsedMs: 0,
      projectionVisits: 0,
      entries: 0,
      messages: 0,
    };
    try {
      return await this.readReplayTimed(
        backend,
        sessionId,
        timing,
        allowProviderWake,
        includeTurns,
        observation,
        options,
      );
    } finally {
      this.recordReplayDiagnostic(backend, sessionId, observation);
      // The adjacent acp_session_replay_source line names where the replay
      // came from; a provider load also logs acp_session_load_timing.
      const elapsedMs = Math.round(performance.now() - timing.startedAt);
      if (elapsedMs >= SLOW_ACP_REPLAY_READ_MS) {
        acpBackendAdapterLog.info("acp_session_read_slow", {
          backend,
          sessionId,
          elapsedMs,
          ...(timing.lockWaitMs !== undefined ? { lockWaitMs: timing.lockWaitMs } : {}),
          ...(timing.clientMs !== undefined ? { clientMs: timing.clientMs } : {}),
          ...(timing.loadWaitMs !== undefined ? { loadWaitMs: timing.loadWaitMs } : {}),
        });
      }
    }
  }

  private async tryReadColdAntigravityReplay(params: {
    session: AcpSessionMetadata;
    allowProviderWake: boolean;
    limit?: number;
    before?: string;
    onFollowingTurn?: (turn: AppServerThreadTurnMetadata | undefined) => void;
    observation?: AcpReplayReadObservation;
  }): Promise<AppServerThreadReplay | undefined> {
    const { session, allowProviderWake, limit, before, onFollowingTurn, observation } = params;
    if (session.hidden) {
      return undefined;
    }
    const ownerEntry = this.findSessionOwner("acp:antigravity", session.sessionId)
      ?? this.acpClients.get("acp:antigravity");
    const warmClient =
      ownerEntry?.initialized && !ownerEntry.disposalStarted
        ? ownerEntry.client
        : undefined;
    if (warmClient) {
      if (warmClient.isSessionLoading?.(session.sessionId) === true) {
        // An explicit wake waits for the in-flight load to settle into memory;
        // passive reads continue to disk without stalling behind `session/load`.
        if (allowProviderWake) return undefined;
      } else if (warmClient.readReplay(session.sessionId).entries.length > 0) {
        return undefined;
      }
    }

    const projectionStartedAt = performance.now();
    this.replayKit ??= await loadAcpReplayKit();
    const workspaceAgentSessionId = antigravityWorkspaceAgentSessionId(session);
    const records = await (
      this.acpRolloutStore?.readUpdatesAsync?.(session)
      ?? this.acpRolloutStore?.readUpdates(session)
      ?? []
    );
    const overlayCutResult = this.acpRolloutStore?.readOverlayCut?.({
      backendId: session.backendId,
      sessionId: session.sessionId,
    });
    const overlayCut = overlayCutResult?.cut ?? `rollout:${records.length}`;
    const overlay = analyzeAntigravityRolloutRecords(records, workspaceAgentSessionId);

    // Pre-#4894 full local rollouts already hold every provider frame on disk.
    if (isCompleteLegacyAntigravityRollout(overlay)) {
      const legacyReplay = this.acpRolloutStore?.readReplay({
        backendId: session.backendId,
        sessionId: session.sessionId,
        cwd: session.cwd,
        workspaceAgentSessionId,
        replayKit: this.replayKit,
      });
      if (legacyReplay && legacyReplay.entries.length > 0 && legacyReplay.threadStatus === "idle") {
        const result: AppServerThreadReplay = {
          ...legacyReplay,
          threadStatus: acpSessionThreadStatus(session.status),
        };
        if (observation) {
          observation.wakeDisposition = "passive-no-wake-rollout";
          observation.source = "rollout-antigravity-legacy-complete";
          observation.overlayCut = overlayCut;
          observation.overlayCount = overlay.syntheticRecords.length + (overlay.previousWorkspace ? 1 : 0);
          observation.projectionMode = "rollout";
          observation.projectionReused = false;
          observation.projectionElapsedMs = performance.now() - projectionStartedAt;
          observation.projectionVisits = result.entries.length;
          observation.entries = result.entries.length;
          observation.messages = result.messages.length;
        }
        this.logSessionReplaySource({
          backend: "acp:antigravity",
          entries: result.entries.length,
          messages: result.messages.length,
          sessionId: session.sessionId,
          source: "rollout-antigravity-legacy-complete",
          observation,
        });
        return result;
      }
    }

    const protocolSessionId = session.agentSessionId ?? session.sessionId;
    const brainPage = await this.antigravityBrainReader.readPage({
      sessionId: session.sessionId,
      protocolSessionId,
      rolloutRecords: records,
      overlayCut,
      cwd: session.cwd,
      workspaceAgentSessionId,
      threadStatus: acpSessionThreadStatus(session.status),
      launchDescriptor: this.getInstalledAgent("acp:antigravity")?.launchDescriptor,
      homeDir: this.options.antigravityBrainHomeDir,
      replayKit: this.replayKit,
      limit,
      before,
    });
    if (brainPage) {
      onFollowingTurn?.(brainPage.followingTurn);
      if (observation) {
        observation.wakeDisposition = "brain-transcript";
        observation.source = "brain-transcript";
        observation.overlayCut = overlayCut;
        observation.overlayCount = overlay.syntheticRecords.length + (overlay.previousWorkspace ? 1 : 0);
        observation.projectionMode = "brain-transcript";
        observation.projectionReused = brainPage.stats.cacheHit;
        observation.projectionElapsedMs = performance.now() - projectionStartedAt;
        observation.projectionVisits = brainPage.stats.stepsParsed;
        observation.entries = brainPage.replay.entries.length;
        observation.messages = brainPage.replay.messages.length;
      }
      this.logSessionReplaySource({
        backend: "acp:antigravity",
        entries: brainPage.replay.entries.length,
        messages: brainPage.replay.messages.length,
        sessionId: session.sessionId,
        source: "brain-transcript",
        observation,
      });
      return brainPage.replay;
    }

    // A workspace-rebound session before its first destination prompt already
    // carries its full prior transcript in `rollout.jsonl` and has no brain file
    // for the new `agentSessionId` yet.
    if (
      overlay.previousWorkspace
      && !overlay.hasProviderOnlyTurns
      && overlay.replayPrompts.length === 0
    ) {
      return this.readRolloutReplay(
        session,
        "rollout-antigravity-workspace-unstarted",
        undefined,
        observation,
        "passive-no-wake-rollout",
      );
    }

    return undefined;
  }

  private async tryReadColdAntigravityTail(
    session: AcpSessionMetadata,
    request: TailRequest,
    source: PassiveTail["source"],
    observation: AcpReplayReadObservation,
  ): Promise<TailResult | undefined> {
    if (session.hidden) {
      return undefined;
    }
    const projectionStartedAt = performance.now();
    const workspaceAgentSessionId = antigravityWorkspaceAgentSessionId(session);
    const records = source?.records?.() ?? await (
      this.acpRolloutStore?.readUpdatesAsync?.(session)
      ?? this.acpRolloutStore?.readUpdates(session)
      ?? []
    );
    const overlayCut = source?.overlayCut
      ?? this.acpRolloutStore?.readOverlayCut?.({
        backendId: session.backendId,
        sessionId: session.sessionId,
      })?.cut
      ?? `rollout:${records.length}`;
    const protocolSessionId = session.agentSessionId ?? session.sessionId;
    const brainTail = await this.antigravityBrainReader.readHistoryTail({
      sessionId: session.sessionId,
      protocolSessionId,
      rolloutRecords: records,
      overlayCut,
      cwd: session.cwd,
      workspaceAgentSessionId,
      threadStatus: acpSessionThreadStatus(session.status),
      launchDescriptor: this.getInstalledAgent("acp:antigravity")?.launchDescriptor,
      homeDir: this.options.antigravityBrainHomeDir,
      replayKit: this.replayKit,
      request,
    });
    if (!brainTail) {
      return undefined;
    }
    observation.wakeDisposition = "brain-transcript";
    observation.source = "brain-transcript";
    observation.overlayCut = overlayCut;
    observation.overlayCount = source?.overlays.length ?? 0;
    observation.projectionMode = "brain-transcript";
    observation.projectionReused = brainTail.stats.cacheHit;
    observation.projectionElapsedMs = performance.now() - projectionStartedAt;
    observation.projectionVisits = brainTail.stats.stepsParsed;
    if (brainTail.result.kind === "page") {
      observation.entries = brainTail.result.entries.length;
      observation.messages = brainTail.result.entries.filter((row) => row.type === "message").length;
    }
    return brainTail.result;
  }

  private async readReplayTimed(
    backend: AcpBackendId,
    sessionId: string,
    timing: AcpReplayReadTiming,
    allowProviderWake = true,
    includeTurns = true,
    observation?: AcpReplayReadObservation,
    readOptions?: {
      limit?: number;
      before?: string;
      requireProviderReplay?: boolean;
      onFollowingTurn?: (turn: AppServerThreadTurnMetadata | undefined) => void;
    },
  ): Promise<AppServerThreadReplay> {
    if (backend === "acp:antigravity" && includeTurns && !readOptions?.requireProviderReplay) {
      const session = this.getSession(backend, sessionId);
      if (session && !session.archivedAt) {
        const coldReplay = await this.tryReadColdAntigravityReplay({
          session,
          allowProviderWake,
          limit: readOptions?.limit,
          before: readOptions?.before,
          onFollowingTurn: readOptions?.onFollowingTurn,
          observation,
        });
        if (coldReplay) {
          return coldReplay;
        }
      }
    }
    if (!allowProviderWake) {
      if (includeTurns) {
        this.replayKit ??= await loadAcpReplayKit();
      }
      return await this.readReplayFromClient(backend, sessionId, {
        timing, allowProviderWake, includeTurns, observation, readOptions,
      });
    }
    this.replayKit ??= await loadAcpReplayKit();
    if (usesMultiSlotAccess(backend, this.options.runtimePolicy)) {
      const lockRequestedAt = performance.now();
      return await this.environmentClientLocks.run(JSON.stringify([backend, sessionId]), async () => {
        timing.lockWaitMs = Math.round(performance.now() - lockRequestedAt);
        const session = this.getSession(backend, sessionId);
        if (!session || session.archivedAt) {
          return await this.readReplayFromClient(backend, sessionId, {
            timing, allowProviderWake, includeTurns, observation, readOptions,
          });
        }
        try {
          const owner = this.findSessionOwner(backend, sessionId);
          const clientStartedAt = performance.now();
          using lease = await this.acquireMultiSlotClientForSessionLocked(session);
          const { client } = lease;
          timing.clientMs = Math.round(performance.now() - clientStartedAt);
          return await this.readReplayFromClient(backend, sessionId, {
            selectedClient: client, cold: owner?.client !== client, timing, allowProviderWake, includeTurns, observation, readOptions,
          });
        } catch (error) {
          return this.loadFailureReplayOrRolloutFallback({ backend, error, session, observation });
        }
      });
    }
    return await this.readReplayFromClient(backend, sessionId, {
      timing, allowProviderWake, includeTurns, observation, readOptions,
    });
  }

  private async readReplayFromClient(
    backend: AcpBackendId,
    sessionId: string,
    options: {
      selectedClient?: AcpRuntimeClient;
      cold?: boolean;
      timing?: AcpReplayReadTiming;
      allowProviderWake: boolean;
      includeTurns?: boolean;
      tail?: PassiveTail;
      observation?: AcpReplayReadObservation;
      readOptions?: {
        limit?: number;
        before?: string;
        requireProviderReplay?: boolean;
        onFollowingTurn?: (turn: AppServerThreadTurnMetadata | undefined) => void;
      };
    },
  ): Promise<AppServerThreadReplay> {
    const { selectedClient, cold, timing, allowProviderWake, includeTurns = true, tail, observation, readOptions } = options;
    const session = this.getSession(backend, sessionId);
    if (!includeTurns) {
      const ownerEntry = this.findSessionOwner(backend, sessionId) ?? this.acpClients.get(backend);
      const warmClient = selectedClient ?? (
        ownerEntry?.initialized && !ownerEntry.disposalStarted
          ? ownerEntry.client
          : undefined
      );
      if (warmClient && warmClient.isSessionLoading?.(sessionId) !== true) {
        const replay = warmClient.readReplay(sessionId);
        this.applyClientObservation(observation, warmClient, sessionId);
        if (replay.entries.length > 0 || warmClient.ownsSession?.(sessionId) === true) {
          if (observation) {
            observation.wakeDisposition = "metadata-only";
            observation.source = "metadata-only";
            observation.entries = replay.entries.length;
            observation.messages = replay.messages.length;
          }
          return replay;
        }
      }
      if (observation) {
        observation.wakeDisposition = "metadata-only";
        observation.source = "metadata-only";
      }
      return {
        entries: [],
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
        threadStatus: session ? acpSessionThreadStatus(session.status) : "idle",
      };
    }
    if (session?.backendId === "acp:antigravity" && session.archivedAt) {
      const snapshot = await this.acpRolloutStore?.readArchiveReplay?.({ ...session, archivedAt: session.archivedAt }, !!tail);
      if (snapshot) {
        const projectionStartedAt = performance.now();
        const overlayResult = tail?.source
          ? { overlays: tail.source.overlays, cut: tail.source.overlayCut }
          : this.acpRolloutStore?.readOverlayCut
            ? this.acpRolloutStore.readOverlayCut({ backendId: session.backendId, sessionId: session.sessionId })
            : {
                overlays: await (this.acpRolloutStore?.readUpdatesAsync?.(session)
                  ?? this.acpRolloutStore?.readUpdates(session) ?? []),
                cut: `archive:${session.archivedAt}`,
              };
        const synthetic = this.readSyntheticHistory(session, overlayResult.overlays);
        const hasSynthetic = synthetic.replay.entries.length > 0;
        const merged = hasSynthetic
          ? this.appendArchivedSyntheticHistory(snapshot, synthetic.replay)
          : snapshot;
        if (observation) {
          const overlayCount = overlayResult.overlays.filter(
            (record) => record.update.kind === ACP_WORKSPACE_HANDOFF_RECORD || isPwrAgentSyntheticAcpUpdate(record.update),
          ).length;
          observation.wakeDisposition = "archive-snapshot";
          observation.source = "archive-snapshot";
          observation.overlayCut = overlayResult.cut;
          observation.overlayCount = overlayCount;
          observation.projectionMode = hasSynthetic ? "archive-merge" : "none";
          observation.projectionElapsedMs = performance.now() - projectionStartedAt;
          observation.projectionVisits = hasSynthetic ? merged.entries.length : 0;
          observation.entries = merged.entries.length;
          observation.messages = merged.messages.length;
        }
        return merged;
      }
    }
    const clientStartedAt = performance.now();
    const ownerEntry = this.findSessionOwner(backend, sessionId) ?? this.acpClients.get(backend);
    // Passive reads inspect only an already-initialized client so they never
    // stall behind another session's in-flight process launch or initialize().
    const cachedClient = selectedClient ?? (
      allowProviderWake
        ? await ownerEntry?.promise.catch(() => undefined)
        : ownerEntry?.initialized && !ownerEntry.disposalStarted
          ? ownerEntry.client
          : undefined
    );
    if (timing && !selectedClient) {
      timing.clientMs = Math.round(performance.now() - clientStartedAt);
    }
    let waitedForLoad = false;
    if (allowProviderWake) {
      // A prompt or refresh may be loading this session. Its transcript is
      // partial until that load settles.
      waitedForLoad = cachedClient?.isSessionLoading?.(sessionId) === true;
      const loadWaitStartedAt = performance.now();
      await cachedClient?.waitForSessionLoad?.(sessionId);
      if (timing && cachedClient?.waitForSessionLoad) {
        timing.loadWaitMs = Math.round(performance.now() - loadWaitStartedAt);
      }
    } else if (cachedClient?.isSessionLoading?.(sessionId) === true) {
      this.applyClientObservation(observation, cachedClient, sessionId);
      // Passive reads never stall behind an in-flight session/load (which may
      // wait on slow MCP startup or interactive folder-trust prompts) and must
      // not expose a partially populated in-memory normalizer.
      return session
        ? this.readRolloutReplay(session, "rollout-passive-no-wake", tail, observation, "passive-loading-rollout")
        : new AcpSessionReplayNormalizer().replay();
    }
    if (session?.archivedAt) {
      const replay = cachedClient?.readReplay(sessionId);
      this.applyClientObservation(observation, cachedClient, sessionId);
      if (replay?.entries.length) {
        if (observation) {
          observation.wakeDisposition = waitedForLoad ? "provider-load-waited" : "warm-memory";
          observation.source = "memory";
        }
        return this.mergeReplayWithSyntheticHistory(session, replay, tail, cachedClient, observation);
      }
      if (backend === "acp:antigravity" && !tail && !readOptions?.requireProviderReplay) {
        const archivedBrain = await this.tryReadColdAntigravityReplay({
          session,
          allowProviderWake,
          limit: readOptions?.limit,
          before: readOptions?.before,
          onFollowingTurn: readOptions?.onFollowingTurn,
          observation,
        });
        if (archivedBrain) {
          return archivedBrain;
        }
      }
      return this.readRolloutReplay(session, "archived-rollout", tail, observation, "archive-snapshot");
    }
    if (cachedClient) {
      const replay = cachedClient.readReplay(sessionId);
      this.applyClientObservation(observation, cachedClient, sessionId);
      const advertisedLoad = acpRuntimeSupportsSessionLoad(this.getInstalledAgent(backend)?.runtimeCapabilities);
      const canLoad = backend === "acp:antigravity"
        ? cachedClient.supportsSessionLoad?.() ?? advertisedLoad : advertisedLoad;
      if (
        session &&
        (cold
          || acpSessionHasConversationHistory(session)
          || (backend === "acp:antigravity" && tail?.source?.hasProviderOnlyHistory === true)) &&
        replay.entries.length === 0 &&
        canLoad
      ) {
        if (!allowProviderWake) {
          return this.readRolloutReplay(session, "rollout-passive-no-wake", tail, observation, "passive-no-wake-rollout");
        }
        try {
          const loadedReplay = await cachedClient.loadSession(session);
          this.applyClientObservation(observation, cachedClient, sessionId);
          return this.providerReplayOrRolloutFallback({
            backend,
            client: cachedClient,
            observation,
            observedSessionHistoryReplay:
              observedAcpSessionHistoryReplay(cachedClient, session.sessionId),
            replay: loadedReplay,
            session,
          });
        } catch (error) {
          acpBackendAdapterLog.warn("acp_session_load_failed", {
            backend,
            error: error instanceof Error ? error.message : String(error),
            sessionId,
          });
          return this.loadFailureReplayOrRolloutFallback({
            backend,
            error,
            observation,
            session,
          });
        }
      }
      if (
        session &&
        replay.entries.length === 0 &&
        !canLoad
      ) {
        return this.readRolloutReplay(session, "rollout-session-load-unsupported", tail, observation, "load-unsupported-rollout");
      }
      if (observation) {
        observation.wakeDisposition = waitedForLoad ? "provider-load-waited" : "warm-memory";
        observation.source = "memory";
      }
      const replayWithSyntheticHistory = session
        ? this.mergeReplayWithSyntheticHistory(session, replay, tail, cachedClient, observation)
        : replay;
      if (observation && !session) {
        observation.entries = replayWithSyntheticHistory.entries.length;
        observation.messages = replayWithSyntheticHistory.messages.length;
      }
      this.logSessionReplaySource({
        backend,
        entries: replayWithSyntheticHistory.entries.length,
        messages: replayWithSyntheticHistory.messages.length,
        sessionId,
        source: "memory",
        observation,
      });
      return replayWithSyntheticHistory;
    }

    if (!session) {
      const replay = new AcpSessionReplayNormalizer().replay();
      if (observation) {
        observation.wakeDisposition = "empty-no-session";
        observation.source = "empty-no-session";
      }
      this.logSessionReplaySource({
        backend,
        entries: 0,
        messages: 0,
        sessionId,
        source: "empty-no-session",
        observation,
      });
      return replay;
    }

    if (
      !acpRuntimeSupportsSessionLoad(
        this.getInstalledAgent(backend)?.runtimeCapabilities,
      )
    ) {
      return this.readRolloutReplay(session, "rollout-session-load-unsupported", tail, observation, "load-unsupported-rollout");
    }
    if (!allowProviderWake) {
      return this.readRolloutReplay(session, "rollout-passive-no-wake", tail, observation, "passive-no-wake-rollout");
    }
    const spawnStartedAt = performance.now();
    const client = await this.getClient(backend, session.executionMode);
    if (timing) {
      timing.clientMs = (timing.clientMs ?? 0) + Math.round(performance.now() - spawnStartedAt);
    }
    try {
      const replay = await client.loadSession(session);
      this.applyClientObservation(observation, client, sessionId);
      void client.refreshSession(session).catch((error) => {
        acpBackendAdapterLog.warn("acp_session_load_failed", {
          backend,
          error: error instanceof Error ? error.message : String(error),
          sessionId,
        });
      });
      return this.providerReplayOrRolloutFallback({
        backend,
        client,
        observation,
        observedSessionHistoryReplay:
          observedAcpSessionHistoryReplay(client, session.sessionId),
        replay,
        session,
      });
    } catch (error) {
      acpBackendAdapterLog.warn("acp_session_load_failed", {
        backend,
        error: error instanceof Error ? error.message : String(error),
        sessionId,
      });
      return this.loadFailureReplayOrRolloutFallback({
        backend,
        error,
        observation,
        session,
      });
    }
  }

  /**
   * Rewinds a Grok session to before a transcript user message. Grok counts
   * its rewind points by prompt, so the message resolves to its ordinal among
   * the session's user messages, which must be a point Grok still offers.
   */
  async rewindSessionBeforeMessage(params: {
    backend: AcpBackendId;
    sessionId: string;
    messageId: string;
  }): Promise<{ promptText?: string; targetPromptIndex: number; updatedAt: number }> {
    const session = this.requireIdleGrokRewindSession(
      params.backend,
      params.sessionId,
    );
    using lease = await this.acquireClientForSession(
      params.backend,
      params.sessionId,
    );
    const { client } = lease;
    if (!client.listRewindPoints || !client.rewindSession) {
      throw new Error("Installed Grok Build does not support conversation rewind");
    }
    await client.ensureSession(session);
    const replay = await withAcpReplayReadScope(
      { caller: "internal-rewind", resource: "replay" },
      () => this.readReplay(params.backend, params.sessionId),
      { overrideCaller: true },
    );
    const userMessages = replay.entries.filter(
      (entry) => entry.type === "message" && entry.role === "user",
    );
    const targetPromptIndex = userMessages.findIndex(
      (entry) => entry.id === params.messageId,
    );
    const target = userMessages[targetPromptIndex];
    if (!target || target.type !== "message") {
      throw new Error("This prompt is no longer in the Grok conversation");
    }
    const points = await client.listRewindPoints(params.sessionId);
    const point = points.find((candidate) => candidate.promptIndex === targetPromptIndex);
    if (!point) {
      throw new Error("Grok cannot rewind to before this prompt");
    }
    // The rewind cannot be undone. A user message Grok does not count as a
    // prompt would shift the ordinal onto a later prompt, so the point Grok
    // offers at that index must show this prompt's text.
    if (!rewindPointShowsPrompt(point, target.text)) {
      throw new Error("Grok's rewind points do not match this transcript; reload the thread and try again");
    }
    const result = await client.rewindSession({
      sessionId: params.sessionId,
      targetPromptIndex,
    });
    return { ...result, targetPromptIndex };
  }

  antigravitySchedules(sessionId: string): ScheduleView | undefined {
    return this.schedules.get(sessionId)?.view;
  }

  isGrokWakePending(sessionId: string): boolean {
    return this.awaitedGrokWakes.has(sessionId);
  }

  supportsActiveAntigravitySteering(sessionId: string): boolean {
    const owner = this.findSessionOwner("acp:antigravity", sessionId);
    return owner !== undefined
      && !owner.disposalStarted
      && !owner.client.disconnected
      && owner.client.steerSession !== undefined
      && owner.client.supportsTurnSteering?.() === true;
  }

  isActiveTurnCompacting(backend: AcpBackendId, sessionId: string): boolean {
    const owner = this.findSessionOwner(backend, sessionId) ?? this.acpClients.get(backend);
    return owner !== undefined
      && !owner.disposalStarted
      && !owner.client.disconnected
      && owner.client.isSessionCompacting?.(sessionId) === true;
  }

  async steerSession(params: {
    backend: AcpBackendId;
    content: AcpPromptContentBlock[];
    interjectionId: string;
    expectedTurnId?: string;
    rejectIfCompacting?: boolean;
    parts?: AppServerThreadMessagePart[];
    prompt?: string;
    sessionId: string;
    text: string;
  }): Promise<{ delivery: "currentTurn" | "nextTurn" }> {
    if (
      params.backend !== "acp:grok"
      && params.backend !== "acp:antigravity"
      && params.backend !== "acp:opencode"
    ) {
      throw new Error(`ACP backend ${params.backend} does not support turn steering`);
    }
    const session = this.getSession(params.backend, params.sessionId);
    if (!session) {
      throw new Error(`ACP session not found: ${params.sessionId}`);
    }
    if (session.status !== "active") {
      const label = params.backend === "acp:antigravity"
        ? "Antigravity"
        : params.backend === "acp:opencode"
          ? "OpenCode"
          : "Grok";
      throw new Error(`The ${label} turn finished before steering was accepted`);
    }
    const owner = usesMultiSlotAccess(params.backend, this.options.runtimePolicy)
      ? this.findSessionOwner(params.backend, params.sessionId)
      : undefined;
    using lease = owner
      ? this.leaseClient(owner.client, owner, params.sessionId)
      : await this.acquireClientForSession(params.backend, params.sessionId);
    if (owner) await owner.promise;
    const { client } = lease;
    if (!client.steerSession || client.supportsTurnSteering?.() !== true) {
      throw new Error(
        params.backend === "acp:antigravity"
          ? "Installed Antigravity CLI does not support turn steering over ACP"
          : params.backend === "acp:opencode"
            ? "Installed OpenCode CLI does not support turn steering over ACP"
            : "Installed Grok Build does not support turn steering over ACP",
      );
    }
    this.assertQuotaAvailable(params.backend, params.sessionId);
    return await client.steerSession({
      sessionId: params.sessionId,
      text: params.text,
      ...(params.expectedTurnId ? { expectedTurnId: params.expectedTurnId } : {}),
      ...(params.rejectIfCompacting ? { rejectIfCompacting: true } : {}),
      ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
      ...(params.parts?.length ? { parts: params.parts } : {}),
      content: params.content,
      interjectionId: params.interjectionId,
    });
  }

  private requireIdleGrokRewindSession(
    backend: AcpBackendId,
    sessionId: string,
  ): AcpSessionMetadata {
    if (backend !== "acp:grok") {
      throw new Error("Conversation rewind is only available for Grok Build threads");
    }
    const session = this.getSession(backend, sessionId);
    if (!session) {
      throw new Error(`ACP session not found: ${sessionId}`);
    }
    if (session.status === "active") {
      throw new Error("Wait for the active Grok turn to finish before rewinding");
    }
    return session;
  }

  async getClient(backend: AcpBackendId, mode: ThreadExecutionMode = "default"): Promise<AcpRuntimeClient> {
    if (this.closed) {
      throw new Error("ACP backend adapter is closed");
    }
    const slot = acpClientSlot(backend, mode, this.options.runtimePolicy);
    const resolving = this.acpClientResolutions.get(slot);
    if (resolving) {
      return await resolving;
    }

    const resolution = this.resolveClient(backend, mode, slot);
    this.acpClientResolutions.set(slot, resolution);
    try {
      return await resolution;
    } finally {
      if (this.acpClientResolutions.get(slot) === resolution) {
        this.acpClientResolutions.delete(slot);
      }
    }
  }

  private sessionEnvironmentKey(shellEnvironment?: Record<string, string>): string {
    return JSON.stringify(
      Object.entries(shellEnvironment ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    );
  }

  private async configureAgentWithSessionEnvironment(
    agent: AcpInstalledAgentRecord,
    shellEnvironment?: Record<string, string>,
  ): Promise<AcpInstalledAgentRecord> {
    if (!agent.launchDescriptor) {
      throw new Error(`ACP backend ${agent.backendId} has no launch descriptor`);
    }
    const configured: AcpInstalledAgentRecord = preserveInstalledAgentLaunchIdentity(agent, {
      ...agent,
      launchDescriptor: await withAcpSessionEnvironment(
        agent.launchDescriptor,
        shellEnvironment,
        this.resolveBaseEnv,
      ),
    });
    const openCodeMode = openCodeOutpostProcessModes.get(agent);
    if (openCodeMode) {
      openCodeOutpostProcessModes.set(configured, openCodeMode);
    }
    return configured;
  }

  private assertOutpostWorkspaceAllowed(directories: readonly (string | undefined)[]): void {
    const policy = this.options.runtimePolicy;
    if (!policy) return;
    const refusedRoots = [...policy.codexProtectedRoots, ...policy.codexReadOnlyRoots];
    for (const raw of directories) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      const candidate = canonicalOutpostPath(raw.trim());
      const candidatePrefix = candidate.endsWith(path.sep) ? candidate : candidate + path.sep;
      for (const refused of refusedRoots) {
        if (/[*?[\]]/u.test(refused)) continue;
        const normalized = canonicalOutpostPath(refused);
        const normalizedPrefix = normalized.endsWith(path.sep) ? normalized : normalized + path.sep;
        if (
          candidate === normalized
          || candidate.startsWith(normalizedPrefix)
          || normalized.startsWith(candidatePrefix)
        ) {
          throw new Error("This Outpost refuses a working directory inside or containing its own state or Codex home.");
        }
      }
    }
  }

  async acquireClientForNewSession(
    backend: AcpBackendId,
    executionMode: ThreadExecutionMode,
    cwd: string | undefined,
    shellEnvironment?: Record<string, string>,
  ): Promise<AcpNewSessionLease> {
    if (this.options.runtimePolicy && !this.options.runtimePolicy.executionModes.includes(executionMode)) {
      throw new Error(
        executionMode === "full-access"
          ? "Full access is unavailable on this Outpost."
          : `Execution mode ${executionMode} is unavailable on this Outpost.`,
      );
    }
    this.assertOutpostWorkspaceAllowed([cwd]);
    const withSessionLease = (
      entry: AcpClientEntry,
      lease: AcpClientLease,
      onBind?: (sessionId: string) => void,
      releaseFront = false,
    ): AcpNewSessionLease => {
      let sessionLease: AcpClientLease | undefined;
      return {
        client: lease.client,
        bindSession: (sessionId) => {
          this.setMultiSlotSessionOwner(backend, sessionId, entry);
          onBind?.(sessionId);
          sessionLease ??= this.leaseClient(entry.client, entry, sessionId);
        },
        ...(releaseFront ? { releaseUnused: () => this.releaseEnvironmentFront(entry) } : {}),
        [Symbol.dispose]() {
          sessionLease?.[Symbol.dispose]();
          sessionLease = undefined;
          lease[Symbol.dispose]();
        },
      };
    };

    if (usesMultiSlotAccess(backend, this.options.runtimePolicy) && shellEnvironment) {
      const agent = withAcpProcessAccess(await this.resolveInstalledAgent(backend), executionMode, this.options.runtimePolicy);
      const configuredAgent = await this.configureAgentWithSessionEnvironment(agent, shellEnvironment);
      const workspaceCwd = backend === "acp:antigravity" && cwd && this.canShareAntigravityWorkspace()
        ? antigravityWorkspaceFrontCwd(configuredAgent, cwd)
        : undefined;
      const { entry, lease } = await this.acquireEnvironmentFront(configuredAgent, workspaceCwd);
      const environmentKey = this.sessionEnvironmentKey(shellEnvironment);
      const capturedEnvironment = { ...shellEnvironment };
      return withSessionLease(
        entry,
        lease,
        (sessionId) => {
          this.setEnvironmentClient(backend, sessionId, {
            environmentKey,
            shellEnvironment: capturedEnvironment,
            entry,
          });
        },
        true,
      );
    }
    if (backend === "acp:antigravity" && cwd && this.canShareAntigravityWorkspace()) {
      const agent = withAcpProcessAccess(await this.resolveInstalledAgent(backend), executionMode, this.options.runtimePolicy);
      const workspaceCwd = antigravityWorkspaceFrontCwd(agent, cwd);
      if (workspaceCwd) {
        const { entry, lease } = await this.acquireEnvironmentFront(agent, workspaceCwd);
        return withSessionLease(entry, lease, undefined, true);
      }
    }
    const client = await this.getClient(backend, executionMode);
    if (usesMultiSlotAccess(backend, this.options.runtimePolicy)) {
      const entry = this.acpClients.get(acpClientSlot(backend, executionMode, this.options.runtimePolicy));
      if (entry && entry.client === client && !entry.disposalStarted) {
        return withSessionLease(entry, this.leaseClient(client, entry));
      }
    }
    return { ...this.leaseClient(client), bindSession() {} };
  }

  /** Called under the registry's session prompt lock, before starting a turn. */
  async prepareSessionEnvironment(
    backend: AcpBackendId,
    sessionId: string,
    shellEnvironment?: Record<string, string>,
  ): Promise<void> {
    await this.environmentClientLocks.run(
      JSON.stringify([backend, sessionId]),
      () => this.prepareSessionEnvironmentLocked(backend, sessionId, shellEnvironment),
    );
  }

  private setEnvironmentClient(
    backend: AcpBackendId,
    sessionId: string,
    route?: AcpEnvironmentClient,
  ): void {
    const key = JSON.stringify([backend, sessionId]);
    this.environmentClients.get(key)?.entry?.environmentSessions?.delete(sessionId);
    if (!route) {
      this.environmentClients.delete(key);
      return;
    }
    this.environmentClients.set(key, route);
    if (route.entry) (route.entry.environmentSessions ??= new Set()).add(sessionId);
  }

  private setMultiSlotSessionOwner(backend: AcpBackendId, sessionId: string, entry?: AcpClientEntry): void {
    const key = multiSlotOwnerKey(backend, sessionId);
    this.multiSlotSessionOwners.get(key)?.claimedSessions?.delete(sessionId);
    if (!entry) {
      this.multiSlotSessionOwners.delete(key);
      return;
    }
    this.multiSlotSessionOwners.set(key, entry);
    (entry.claimedSessions ??= new Set()).add(sessionId);
  }

  private async prepareSessionEnvironmentLocked(
    backend: AcpBackendId,
    sessionId: string,
    shellEnvironment?: Record<string, string>,
    executionMode?: ThreadExecutionMode,
    loadOptions?: Parameters<AcpRuntimeClient["loadSession"]>[1],
    forceWorker = false,
  ): Promise<void> {
    if (this.closed) {
      throw new Error("ACP backend adapter is closed");
    }
    const key = JSON.stringify([backend, sessionId]);
    const previous = this.environmentClients.get(key);
    const environmentKey = this.sessionEnvironmentKey(shellEnvironment);
    if (!previous && !shellEnvironment) {
      return;
    }
    const session = this.getSession(backend, sessionId);
    if (!session) {
      throw new Error(`ACP session not found: ${sessionId}`);
    }
    const agent = withAcpProcessAccess(await this.resolveInstalledAgent(backend), executionMode ?? session.executionMode, this.options.runtimePolicy);
    const configuredAgent = await this.configureAgentWithSessionEnvironment(agent, shellEnvironment);
    const launchIdentity = this.clientLaunchIdentity(configuredAgent);
    const workspaceCwd = this.scopedWorkspaceCwd(configuredAgent, session, forceWorker);
    const previousEntry = previous?.entry;
    const environmentUnchanged = previous?.environmentKey === environmentKey;
    const disconnected = previousEntry?.client.disconnected === true;
    if (environmentUnchanged && previousEntry?.launchIdentity === launchIdentity
      && previousEntry.workspaceCwd === workspaceCwd && !disconnected
      && !previousEntry.disposalStarted) {
      return;
    }
    if (usesMultiSlotAccess(backend, this.options.runtimePolicy)) {
      await this.joinEnvironmentFrontLocked({
        session, previous, environmentKey, shellEnvironment, configuredAgent, workspaceCwd, forceWorker,
        executionMode: executionMode ?? session.executionMode, loadOptions,
      });
      return;
    }
    let owner: AcpRuntimeClient | undefined;
    if (previousEntry) {
      if (disconnected || previousEntry.disposalStarted) await this.disposeAcpClient(previousEntry);
      owner = await previousEntry.promise;
    } else if (!previous) {
      // A saved route with no process reopens directly from its setup variables.
      owner = await this.resolveSessionClient(backend, sessionId);
    }
    if (
      owner
      && !owner.disconnected
      && !previousEntry?.disposalStarted
      && (previousEntry || owner.ownsSession?.(sessionId) === true)
      && (
        session.status === "active"
        || previousEntry?.leases?.size
        || owner.hasActiveTurns?.() === true
        || owner.hasActiveOperations?.() === true
      )
    ) {
      // Settings changes take effect once the owning process is idle. Keep
      // cancellation and other live-session RPCs on that process meanwhile.
      if (environmentUnchanged) {
        return;
      }
      throw new Error("Wait for the ACP operation to finish before changing its environment.");
    }
    if (owner && !(owner.supportsSessionLoad?.() ?? acpRuntimeSupportsSessionLoad(agent.runtimeCapabilities))) {
      throw new Error("This ACP provider cannot reload an existing session with a new environment. Clear the environment selection to continue.");
    }
    const client = this.createAcpClient(configuredAgent);
    const entry: AcpClientEntry = {
      client,
      launchIdentity,
      promise: Promise.resolve(client),
      supportsSessionLoad: true,
    };
    this.ownedAcpClients.set(entry, backend);
    try {
      entry.promise = (async () => {
        await client.initialize();
        if (this.closed) throw new Error("ACP backend adapter is closed");
        if (client.supportsSessionLoad?.() === false) {
          throw new Error("This ACP provider cannot reload an existing session with a new environment.");
        }
        const metadata = this.getSession(backend, sessionId) ?? session;
        if (loadOptions) {
          await client.ensureSession(metadata, loadOptions);
        } else {
          await client.ensureSession(metadata);
        }
        if (this.closed) throw new Error("ACP backend adapter is closed");
        entry.initialized = true;
        return client;
      })();
      await entry.promise;
    } catch (error) {
      await this.disposeAcpClient(entry);
      throw error;
    }
    this.setEnvironmentClient(backend, sessionId, {
      environmentKey,
      shellEnvironment: shellEnvironment ? { ...shellEnvironment } : undefined,
      entry,
    });
    if (previousEntry) {
      await this.disposeAcpClient(previousEntry);
    }
  }

  private async acquireEnvironmentFront(
    agent: AcpInstalledAgentRecord,
    workspaceCwd?: string,
    sessionId?: string,
  ): Promise<{ entry: AcpClientEntry; lease: AcpClientLease }> {
    if (this.closed) throw new Error("ACP backend adapter is closed");
    const backend = agent.backendId;
    const launchIdentity = this.clientLaunchIdentity(agent);
    const poolKey = JSON.stringify([backend, launchIdentity, workspaceCwd]);
    let entry = this.environmentFronts.get(poolKey);
    while (entry && (entry.disposalStarted || entry.client.disconnected)) {
      await this.disposeAcpClient(entry);
      if (this.closed) throw new Error("ACP backend adapter is closed");
      entry = this.environmentFronts.get(poolKey);
    }
    if (!entry) {
      const client = this.createAcpClient(agent, workspaceCwd);
      const created: AcpClientEntry = {
        client, launchIdentity, workspaceCwd, promise: Promise.resolve(client), supportsSessionLoad: true, poolKey,
      };
      created.promise = (async () => {
        await client.initialize();
        if (this.closed) throw new Error("ACP backend adapter is closed");
        if (client.supportsSessionLoad?.() === false) {
          throw new Error("This ACP provider cannot reload an existing session with a new environment.");
        }
        created.initialized = true;
        return client;
      })();
      this.ownedAcpClients.set(created, backend);
      this.environmentFronts.set(poolKey, created);
      entry = created;
    }
    const lease = this.leaseClient(entry.client, entry, sessionId);
    try {
      await entry.promise;
      return { entry, lease };
    } catch (error) {
      lease[Symbol.dispose]();
      await this.disposeAcpClient(entry).catch(() => undefined);
      throw error;
    }
  }

  /** Transfer to the pool entry matching the launch environment and workspace scope. */
  private async joinEnvironmentFrontLocked(params: {
    session: AcpSessionMetadata;
    previous: AcpEnvironmentClient | undefined;
    environmentKey: string;
    shellEnvironment: Record<string, string> | undefined;
    configuredAgent: AcpInstalledAgentRecord;
    workspaceCwd: string | undefined;
    forceWorker: boolean;
    executionMode: ThreadExecutionMode;
    loadOptions: Parameters<AcpRuntimeClient["loadSession"]>[1] | undefined;
  }): Promise<void> {
    const { session, previous, loadOptions } = params;
    const { backendId: backend, sessionId } = session;
    if (previous?.entry?.client.disconnected) await this.disposeAcpClient(previous.entry);
    if (!params.shellEnvironment) {
      using _lease = await this.acquireDirectMultiSlotClientForSessionLocked(
        session, params.executionMode, params.forceWorker,
      );
      this.setEnvironmentClient(backend, sessionId);
      if (previous?.entry) await this.releaseEnvironmentFront(previous.entry);
      return;
    }
    const { entry: front, lease } = await this.acquireEnvironmentFront(params.configuredAgent, params.workspaceCwd);
    try {
      using _lease = lease;
      await this.claimMultiSlotSession(backend, sessionId, front);
      // Confirm a transfer's selection on this first load, before reuse.
      const metadata = this.getSession(backend, sessionId) ?? session;
      if (loadOptions) {
        await front.client.ensureSession(metadata, loadOptions);
      } else {
        await front.client.ensureSession(metadata);
      }
      if (this.closed) throw new Error("ACP backend adapter is closed");
    } catch (error) {
      // A failed load may have opened the session; stop a front only it used.
      await this.releaseEnvironmentFront(front, (routed) => routed !== sessionId).catch(() => undefined);
      throw error;
    }
    this.setEnvironmentClient(backend, sessionId, {
      environmentKey: params.environmentKey,
      shellEnvironment: { ...params.shellEnvironment },
      entry: front,
    });
    if (previous?.entry && previous.entry !== front) await this.releaseEnvironmentFront(previous.entry);
  }

  /**
   * Stop an environment process once it has no leases, the agent holds no
   * session open there, and no routed session can need it. Idle-closed sessions
   * keep their routing; `isRoutedSessionBusy` judges them, and without it any
   * routed session keeps the process. Their next request starts or joins one.
   */
  private async releaseEnvironmentFront(
    entry: AcpClientEntry,
    isRoutedSessionBusy?: (sessionId: string) => boolean,
  ): Promise<void> {
    const backend = this.ownedAcpClients.get(entry);
    if (this.closed || !backend || entry.disposalStarted || entry.leases?.size) return;
    if (entry.sharedSlot && this.acpClients.get(entry.sharedSlot) === entry) return;
    if (this.retainedAcpClients.get(backend)?.has(entry)) return;
    if (entry.client.hasOpenSessions?.() !== false) return;
    let routedSessions = 0;
    for (const sessionId of entry.environmentSessions ?? []) {
      if (!isRoutedSessionBusy || isRoutedSessionBusy(sessionId)) return;
      routedSessions++;
    }
    for (const sessionId of entry.claimedSessions ?? []) {
      if (entry.environmentSessions?.has(sessionId)) continue;
      if (!isRoutedSessionBusy || isRoutedSessionBusy(sessionId)) return;
      routedSessions++;
    }
    acpBackendAdapterLog.info("acp_environment_process_released", { backend, routedSessions });
    await this.disposeAcpClient(entry);
  }

  private logEnvironmentReleaseFailure(backend: AcpBackendId, error: unknown): void {
    acpBackendAdapterLog.warn("acp_environment_process_release_failed", {
      backend,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  retireManagedReviewSession(backend: AcpBackendId, sessionId: string): void {
    this.findSessionOwner(backend, sessionId)?.client.retireManagedReviewSession?.(sessionId);
  }

  /** Release one session on its current process, without starting a worker. */
  async closeSettledSession(
    backend: AcpBackendId,
    sessionId: string,
    isSessionBusy: () => boolean,
    isStillSettled: () => Promise<boolean>,
  ): Promise<void> {
    if (this.closed) return;
    const entry = this.findSessionOwner(backend, sessionId);
    if (!entry || entry.client.disconnected || entry.disposalStarted) return;
    await entry.client.closeIdleSessions?.({
      idleMs: 0,
      sessionId,
      isStillSettled,
      isSessionBusy: () => this.closed || entry.disposalStarted === true
        || this.findSessionOwner(backend, sessionId) !== entry || isSessionBusy(),
    });
    // Other sessions routed to this process have not been checked here.
    await this.releaseEnvironmentFront(entry, (routed) => routed !== sessionId || isSessionBusy());
  }

  /**
   * Close sessions idle for `idleMs` on every live ACP process, so each agent
   * stops their MCP servers (`AcpAgentClient.closeIdleSessions`). The next
   * request for a closed session reloads it. Never throws.
   */
  async closeIdleSessions(params: {
    idleMs: number;
    isSessionBusy: (backend: AcpBackendId, sessionId: string) => boolean;
  }): Promise<void> {
    if (this.closed) return;
    const owners = new Map<AcpClientEntry, AcpBackendId>();
    for (const [entry, backend] of this.ownedAcpClients) {
      // An empty route set still marks a dedicated process until it exits.
      if (entry.poolKey || entry.environmentSessions) owners.set(entry, backend);
    }
    for (const [slot, entry] of this.acpClients) {
      owners.set(entry, backendForClientSlot(slot));
    }
    for (const [backend, entries] of this.retainedAcpClients) {
      for (const entry of entries) owners.set(entry, backend);
    }
    for (const [entry, backend] of owners) {
      if (this.closed) return;
      if (entry.disposalStarted && !entry.disposePromise) {
        await this.disposeAcpClient(entry).catch((error: unknown) => this.logEnvironmentReleaseFailure(backend, error));
        continue;
      }
      if (entry.client.disconnected && entry.workspaceCwd && !entry.disposePromise) {
        await this.disposeAcpClient(entry).catch((error: unknown) => this.logEnvironmentReleaseFailure(backend, error));
        continue;
      }
      if (entry.client.disconnected || entry.disposePromise || !entry.client.closeIdleSessions) continue;
      try {
        await entry.client.closeIdleSessions({
          idleMs: params.idleMs,
          isSessionBusy: (sessionId) => params.isSessionBusy(backend, sessionId),
        });
      } catch (error) {
        acpBackendAdapterLog.warn("acp_idle_session_close_failed", {
          backend,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      try {
        await this.releaseEnvironmentFront(entry, (sessionId) => params.isSessionBusy(backend, sessionId));
      } catch (error) {
        this.logEnvironmentReleaseFailure(backend, error);
      }
    }
  }

  /**
   * Send session/cancel through the process already running the session, for
   * a quit that must not launch or prepare anything. Returns false when no
   * live client can own the session.
   */
  async cancelRunningSession(
    backend: AcpBackendId,
    sessionId: string,
  ): Promise<boolean> {
    if (this.closed) {
      return false;
    }
    const owner =
      this.findSessionOwner(backend, sessionId) ?? this.acpClients.get(backend);
    if (!owner || owner.client.disconnected || owner.disposalStarted) {
      return false;
    }
    using lease = this.leaseClient(owner.client, owner, sessionId);
    await lease.client.cancelSession(sessionId);
    return true;
  }

  /** Keep a selected environment front alive until the caller disposes the lease. */
  async acquireClientForSession(
    backend: AcpBackendId,
    sessionId: string,
    forceWorker = false,
  ): Promise<AcpClientLease> {
    const key = JSON.stringify([backend, sessionId]);
    if (usesMultiSlotAccess(backend, this.options.runtimePolicy)) {
      return await this.environmentClientLocks.run(key, async () => {
        const session = this.getSession(backend, sessionId);
        if (!session) throw new Error(`ACP session not found: ${sessionId}`);
        return await this.acquireMultiSlotClientForSessionLocked(session, undefined, undefined, forceWorker);
      });
    }
    if (this.environmentClients.has(key)) {
      return await this.environmentClientLocks.run(key, async () => {
        for (;;) {
          const previous = this.environmentClients.get(key);
          if (!previous) break;
          try {
            await this.prepareSessionEnvironmentLocked(backend, sessionId, previous.shellEnvironment);
          } catch (error) {
            // A failed replacement leaves the original usable process available.
            const original = previous.entry;
            if (this.closed || !original || original.client.disconnected || original.disposalStarted) throw error;
            return this.leaseClient(original.client, original, sessionId);
          }
          const prepared = this.environmentClients.get(key)?.entry;
          if (!this.closed && prepared && !prepared.disposalStarted) {
            return this.leaseClient(prepared.client, prepared, sessionId);
          }
        }
        return this.leaseClient(await this.resolveSessionClient(backend, sessionId));
      });
    }
    return this.leaseClient(await this.resolveSessionClient(backend, sessionId));
  }

  private async resolveSessionClient(backend: AcpBackendId, sessionId: string): Promise<AcpRuntimeClient> {
    let current: AcpRuntimeClient;
    try {
      current = await this.getClient(backend);
    } catch (error) {
      // A broken replacement path must not strand a session whose original
      // process is still alive. New sessions still observe the launch failure.
      const owner = this.findSessionOwner(backend, sessionId);
      if (owner && !owner.client.disconnected) {
        return await owner.promise;
      }
      throw error;
    }
    if (current.ownsSession?.(sessionId) === true) {
      return current;
    }
    const owner = this.findSessionOwner(backend, sessionId);
    return owner && !owner.client.disconnected ? await owner.promise : current;
  }

  private leaseClient(client: AcpRuntimeClient, entry?: AcpClientEntry, sessionId?: string): AcpClientLease {
    if (!entry) return { client, [Symbol.dispose]() {} };
    const leases = entry.leases ??= new Map();
    const lease = leases.get(sessionId) ?? { count: 0 };
    leases.set(sessionId, lease);
    lease.count++;
    return {
      client,
      [Symbol.dispose]() {
        if (--lease.count === 0) {
          leases.delete(sessionId);
          lease.drained?.resolve();
        }
      },
    };
  }

  private async acquireMultiSlotClientForSessionLocked(
    session: AcpSessionMetadata,
    executionMode = session.executionMode,
    loadOptions?: Parameters<AcpRuntimeClient["loadSession"]>[1],
    forceWorker = false,
  ): Promise<AcpClientLease> {
    const { backendId: backend, sessionId } = session;
    const key = JSON.stringify([backend, sessionId]);
    for (;;) {
      const environment = this.environmentClients.get(key);
      if (!environment) break;
      await this.prepareSessionEnvironmentLocked(backend, sessionId, environment.shellEnvironment, executionMode, loadOptions, forceWorker);
      // Preparation drops the record when the session has no setup variables.
      const prepared = this.environmentClients.get(key);
      if (!prepared) break;
      // A sweep may have started disposal while preparation returned.
      const entry = prepared.entry;
      if (!entry || entry.disposalStarted) continue;
      const lease = this.leaseClient(entry.client, entry, sessionId);
      try {
        await this.claimMultiSlotSession(backend, sessionId, entry);
        await entry.promise;
        return lease;
      } catch (error) {
        lease[Symbol.dispose]();
        throw error;
      }
    }
    return await this.acquireDirectMultiSlotClientForSessionLocked(session, executionMode, forceWorker);
  }

  private async acquireDirectMultiSlotClientForSessionLocked(
    session: AcpSessionMetadata,
    executionMode: ThreadExecutionMode,
    forceWorker: boolean,
  ): Promise<AcpClientLease> {
    const { backendId: backend, sessionId } = session;
    if (backend === "acp:antigravity" && !forceWorker) {
      const agent = withAcpProcessAccess(await this.resolveInstalledAgent(backend), executionMode, this.options.runtimePolicy);
      const workspaceCwd = this.scopedWorkspaceCwd(agent, session, false);
      if (workspaceCwd) {
        const { entry, lease } = await this.acquireEnvironmentFront(agent, workspaceCwd, sessionId);
        try {
          await this.claimMultiSlotSession(backend, sessionId, entry);
          return lease;
        } catch (error) {
          lease[Symbol.dispose]();
          // The source may have refused to close after we started the target.
          await this.releaseEnvironmentFront(entry).catch((failure: unknown) => this.logEnvironmentReleaseFailure(backend, failure));
          throw error;
        }
      }
    }
    return await this.acquireSharedMultiSlotClientForSessionLocked(session, executionMode);
  }

  private scopedWorkspaceCwd(agent: AcpInstalledAgentRecord, session: AcpSessionMetadata, forceWorker: boolean): string | undefined {
    if (forceWorker || !this.canShareAntigravityWorkspace()
      || session.requiresAgentSessionRebind || session.additionalDirectories?.length
      || session.cwd !== session.antigravityPrimaryCwd) return undefined;
    return antigravityWorkspaceFrontCwd(agent, session.cwd);
  }

  private canShareAntigravityWorkspace(): boolean {
    return this.agentToolMcpServer !== undefined && this.managedMcpGatewayAvailable
      && isAgentToolAdvertisedLocally("search_mcp_tools") && isAgentToolAdvertisedLocally("call_mcp_tool");
  }

  private async acquireSharedMultiSlotClientForSessionLocked(
    { backendId: backend, sessionId }: AcpSessionMetadata,
    executionMode: ThreadExecutionMode,
  ): Promise<AcpClientLease> {
    const client = await this.getClient(backend, executionMode);
    const entry = this.acpClients.get(acpClientSlot(backend, executionMode, this.options.runtimePolicy));
    if (!entry || entry.client !== client || entry.disposalStarted) {
      const label = backend === "acp:antigravity" ? "Antigravity" : backend === "acp:opencode" ? "OpenCode" : "Grok";
      throw new Error(`${label}'s process changed while opening the session. Try again.`);
    }
    await this.claimMultiSlotSession(backend, sessionId, entry);
    return this.leaseClient(client, entry, sessionId);
  }

  private async claimMultiSlotSession(
    backend: AcpBackendId,
    sessionId: string,
    target: AcpClientEntry,
  ): Promise<void> {
    const source = this.findSessionOwner(backend, sessionId);
    if (source === target) return;
    if (this.closed) throw new Error("ACP backend adapter is closed");
    const label = backend === "acp:antigravity" ? "Antigravity" : backend === "acp:opencode" ? "OpenCode" : "Grok";
    const lease = source?.leases?.get(sessionId);
    if (lease && source && !source.disposalStarted && !source.client.disconnected) {
      lease.drained ??= Promise.withResolvers<void>();
      throw new AcpSessionTransferBusyError(lease.drained.promise, label);
    }
    const ownerKey = multiSlotOwnerKey(backend, sessionId);
    this.multiSlotTransfers.add(ownerKey);
    let released: AcpClientEntry | undefined;
    try {
      if (source && this.ownedAcpClients.has(source)) {
        if (target.client.supportsSessionLoad?.() !== true) {
          throw new Error(`This ${label} runtime cannot load the session in another process.`);
        }
        if (source.disposalStarted || source.client.disconnected) {
          await this.disposeAcpClient(source);
        } else {
          if (!source.client.closeSessionForTransfer) {
            throw new Error(`This ${label} runtime cannot release the session for transfer.`);
          }
          await source.client.closeSessionForTransfer(sessionId);
          released = source;
        }
      }
      if (this.closed) throw new Error("ACP backend adapter is closed");
      this.setMultiSlotSessionOwner(backend, sessionId, target);
    } finally {
      this.multiSlotTransfers.delete(ownerKey);
    }
    // Stop an environment process this session leaves once nothing routes
    // there. A caller that still records the session there releases it later.
    if (released) await this.releaseEnvironmentFront(released);
  }

  private async resolveClient(backend: AcpBackendId, mode: ThreadExecutionMode, slot: AcpClientSlot): Promise<AcpRuntimeClient> {
    const agent = withAcpProcessAccess(await this.resolveInstalledAgent(backend), mode, this.options.runtimePolicy);
    if (this.closed) {
      throw new Error("ACP backend adapter is closed");
    }
    const launchIdentity = this.clientLaunchIdentity(agent);
    let cached = this.acpClients.get(slot);
    if (cached?.client.disconnected) {
      // Keep the dead owner fenced until its process tree has been reaped.
      await this.disposeAcpClient(cached);
      if (this.closed) throw new Error("ACP backend adapter is closed");
      this.acpClients.delete(slot);
      cached = undefined;
    }
    if (cached?.launchIdentity === launchIdentity) {
      return await cached.promise;
    }
    if (cached) {
      // One ACP client owns every live turn and RPC for this backend. Keep
      // routing to that process until its last operation reaches a terminal
      // state; the next idle lookup adopts the new path.
      if (
        cached.client.hasActiveTurns?.() === true
        || cached.client.hasActiveOperations?.() === true
      ) {
        return await cached.promise;
      }
      this.acpClients.delete(slot);
      const supportsSessionLoad =
        cached.client.supportsSessionLoad?.() ?? cached.supportsSessionLoad;
      if (
        !supportsSessionLoad
        && cached.client.hasRetainableSessions?.() === true
      ) {
        // Replace the launch target without replacing ownership of sessions
        // that the new process has no protocol method to recover.
        this.retainAcpClient(backend, cached);
      } else {
        await this.disposeAcpClient(cached);
      }
      if (this.closed) {
        throw new Error("ACP backend adapter is closed");
      }
    }

    const client = this.createAcpClient(agent);
    const entry: AcpClientEntry = {
      client,
      launchIdentity,
      promise: Promise.resolve(client),
      supportsSessionLoad: acpRuntimeSupportsSessionLoad(
        agent.runtimeCapabilities,
      ),
      sharedSlot: slot,
    };
    entry.promise = (async () => {
      await client.initialize();
      if (this.closed) {
        await this.disposeAcpClient(entry);
        throw new Error("ACP backend adapter is closed");
      }
      entry.initialized = true;
      return client;
    })();
    this.ownedAcpClients.set(entry, backend);
    this.acpClients.set(slot, entry);
    entry.promise.catch(() => {
      if (this.acpClients.get(slot) === entry && !entry.client.disconnected) {
        this.acpClients.delete(slot);
      }
    });
    return await entry.promise;
  }

  private ownerIdForClient(client: AcpRuntimeClient | undefined): number | undefined {
    if (!client) return undefined;
    let id = this.clientOwnerIds.get(client);
    if (id === undefined) {
      id = ++this.nextClientOwnerId;
      this.clientOwnerIds.set(client, id);
    }
    return id;
  }

  private evictProjectedReplay(backend: AcpBackendId, sessionId: string): void {
    this.projectedReplayCache.delete(JSON.stringify([backend, sessionId]));
  }

  private applyClientObservation(
    observation: AcpReplayReadObservation | undefined,
    client: AcpRuntimeClient | undefined,
    sessionId: string,
  ): AcpClientReplayRevision | undefined {
    if (!client) return undefined;
    const ownerId = this.ownerIdForClient(client);
    const revision = client.readReplayRevision?.(sessionId);
    if (observation) {
      observation.ownerId = ownerId;
      if (revision) {
        observation.sessionGeneration = revision.sessionGeneration;
        observation.normalizerRevision = revision.normalizerRevision;
        observation.cancelDelivered = revision.cancelDelivered;
      }
    }
    return revision;
  }

  private recordReplayDiagnostic(
    backend: AcpBackendId,
    sessionId: string,
    observation: AcpReplayReadObservation,
  ): void {
    acpReplayDiagnostics.record({
      backend,
      sessionId,
      route: observation.route,
      allowProviderWake: observation.allowProviderWake,
      wakeDisposition: observation.wakeDisposition,
      source: observation.source,
      ...(observation.ownerId !== undefined ? { ownerId: observation.ownerId } : {}),
      ...(observation.sessionGeneration !== undefined ? { sessionGeneration: observation.sessionGeneration } : {}),
      ...(observation.normalizerRevision !== undefined ? { normalizerRevision: observation.normalizerRevision } : {}),
      ...(observation.cancelDelivered !== undefined ? { cancelDelivered: observation.cancelDelivered } : {}),
      overlayCut: observation.overlayCut,
      overlayCount: observation.overlayCount,
      projectionMode: observation.projectionMode,
      projectionReused: observation.projectionReused,
      projectionElapsedMs: observation.projectionElapsedMs,
      projectionVisits: observation.projectionVisits,
      entries: observation.entries,
      messages: observation.messages,
      ...(observation.passiveOutcome ? { passiveOutcome: observation.passiveOutcome } : {}),
    });
  }

  private resolveOverlayCut(
    session: AcpSessionMetadata,
    tail?: PassiveTail,
  ): { overlays: AcpRolloutRecord[]; overlayCut: string; overlayCount: number; cacheable: boolean } {
    const workspaceAgentSessionId = antigravityWorkspaceAgentSessionId(session);
    const suffix = `|w:${workspaceAgentSessionId ? acpReplayDiagnostics.shortHash(workspaceAgentSessionId) : "0"}|a:${session.archivedAt ?? 0}`;
    if (tail?.source) {
      const overlays = tail.source.overlays;
      const baseCut = tail.source.overlayCut;
      return {
        overlays,
        overlayCut: `${baseCut ?? "passive-unversioned"}${suffix}`,
        overlayCount: overlays.length,
        cacheable: baseCut !== undefined,
      };
    }
    const store = this.acpRolloutStore;
    if (!store) {
      return { overlays: [], overlayCut: `no-store${suffix}`, overlayCount: 0, cacheable: true };
    }
    if (store.readOverlayCut) {
      const cut: AcpRolloutOverlayCut = store.readOverlayCut({
        backendId: session.backendId,
        sessionId: session.sessionId,
      });
      return {
        overlays: cut.overlays,
        overlayCut: `${cut.cut}${suffix}`,
        overlayCount: cut.overlays.length,
        cacheable: true,
      };
    }
    const records = store.readUpdates(session);
    return {
      overlays: records,
      overlayCut: `unversioned-store${suffix}`,
      overlayCount: records.length,
      cacheable: false,
    };
  }

  private readCachedProjectedReplay(params: {
    session: AcpSessionMetadata;
    replay: AppServerThreadReplay;
    revision: AcpClientReplayRevision;
    ownerId: number;
    overlayCut: string;
  }): AppServerThreadReplay | undefined {
    const key = JSON.stringify([params.session.backendId, params.session.sessionId]);
    const cached = this.projectedReplayCache.get(key);
    if (!cached) return undefined;
    const workspaceAgentSessionId = antigravityWorkspaceAgentSessionId(params.session);
    if (
      cached.clientInstanceId !== params.revision.clientInstanceId
      || cached.ownerId !== params.ownerId
      || cached.sessionGeneration !== params.revision.sessionGeneration
      || cached.normalizerRevision !== params.revision.normalizerRevision
      || cached.cancelDelivered !== params.revision.cancelDelivered
      || cached.cwd !== params.session.cwd
      || cached.executionMode !== params.session.executionMode
      || cached.hidden !== Boolean(params.session.hidden)
      || cached.archivedAt !== params.session.archivedAt
      || cached.workspaceAgentSessionId !== workspaceAgentSessionId
      || cached.sessionStatus !== params.session.status
      || cached.overlayCut !== params.overlayCut
      || cached.rawEntriesRef !== params.replay.entries
      || cached.rawMessagesRef !== params.replay.messages
      || cached.rawThreadStatus !== params.replay.threadStatus
      || cached.rawContextWindow !== params.replay.contextWindow
      || cached.rawLastUserMessage !== params.replay.lastUserMessage
      || cached.rawLastAssistantMessage !== params.replay.lastAssistantMessage
    ) {
      return undefined;
    }
    this.projectedReplayCache.delete(key);
    this.projectedReplayCache.set(key, cached);
    return cached.projected;
  }

  private storeCachedProjectedReplay(params: {
    session: AcpSessionMetadata;
    replay: AppServerThreadReplay;
    projected: AppServerThreadReplay;
    revision: AcpClientReplayRevision;
    ownerId: number;
    overlayCut: string;
  }): AppServerThreadReplay {
    const { session, replay, projected, revision, ownerId, overlayCut } = params;
    // Never freeze arrays still owned by the live AcpSessionReplayNormalizer.
    const frozenEntries = Object.freeze(
      projected.entries === replay.entries ? [...projected.entries] : projected.entries,
    ) as AppServerThreadReplay["entries"];
    const frozenMessages = Object.freeze(
      projected.messages === replay.messages ? [...projected.messages] : projected.messages,
    ) as AppServerThreadReplay["messages"];
    const frozenProjected: AppServerThreadReplay = Object.freeze({
      ...projected,
      entries: frozenEntries,
      messages: frozenMessages,
    });
    const key = JSON.stringify([session.backendId, session.sessionId]);
    this.projectedReplayCache.delete(key);
    this.projectedReplayCache.set(key, {
      clientInstanceId: revision.clientInstanceId,
      ownerId,
      sessionGeneration: revision.sessionGeneration,
      normalizerRevision: revision.normalizerRevision,
      cancelDelivered: revision.cancelDelivered,
      cwd: session.cwd,
      executionMode: session.executionMode,
      hidden: Boolean(session.hidden),
      archivedAt: session.archivedAt,
      workspaceAgentSessionId: antigravityWorkspaceAgentSessionId(session),
      sessionStatus: session.status,
      overlayCut,
      rawEntriesRef: replay.entries,
      rawMessagesRef: replay.messages,
      rawThreadStatus: replay.threadStatus,
      rawContextWindow: replay.contextWindow,
      rawLastUserMessage: replay.lastUserMessage,
      rawLastAssistantMessage: replay.lastAssistantMessage,
      projected: frozenProjected,
    });
    if (this.projectedReplayCache.size > MAX_CACHED_PROJECTED_REPLAYS) {
      const oldest = this.projectedReplayCache.keys().next().value;
      if (oldest !== undefined) this.projectedReplayCache.delete(oldest);
    }
    return frozenProjected;
  }

  private readRolloutReplay(
    session: AcpSessionMetadata,
    source: string,
    tail?: PassiveTail,
    observation?: AcpReplayReadObservation,
    wakeDisposition: AcpReplayWakeDisposition = "passive-no-wake-rollout",
  ): AppServerThreadReplay {
    if (tail) tail.usedRollout = true;
    const projectionStartedAt = performance.now();
    const replay = tail?.source?.replay() ??
      this.acpRolloutStore?.readReplay({
        backendId: session.backendId,
        sessionId: session.sessionId,
        cwd: session.cwd,
        workspaceAgentSessionId: antigravityWorkspaceAgentSessionId(session),
        replayKit: this.replayKit,
      }) ?? new AcpSessionReplayNormalizer().replay();
    if (observation) {
      observation.wakeDisposition = wakeDisposition;
      observation.source = source;
      observation.overlayCut = tail?.source?.overlayCut ?? "rollout";
      observation.overlayCount = tail?.source?.overlays.length ?? 0;
      observation.projectionMode = "rollout";
      observation.projectionReused = false;
      observation.projectionElapsedMs = performance.now() - projectionStartedAt;
      observation.projectionVisits = replay.entries.length;
      observation.entries = replay.entries.length;
      observation.messages = replay.messages.length;
    }
    this.logSessionReplaySource({
      backend: session.backendId,
      entries: replay.entries.length,
      messages: replay.messages.length,
      sessionId: session.sessionId,
      source,
      observation,
    });
    return {
      ...replay,
      threadStatus: acpSessionThreadStatus(session.status),
    };
  }

  private validateRestoredAntigravityReplay(
    session: AcpSessionMetadata,
    snapshot: AppServerThreadReplay,
    replay: AppServerThreadReplay,
  ): void {
    const store = this.acpRolloutStore;
    if (!store) return;
    const records = store.readUpdates(session);
    const { previous } = acpWorkspaceHistory(records, antigravityWorkspaceAgentSessionId(session));
    const provider = prependAcpWorkspaceHistory(previous, replay);
    const synthetic = this.readSyntheticHistory(session, records);
    const positions = archivedAcpSyntheticPositions(snapshot, provider, synthetic.replay);
    // Both sides receive the same local completions, including results that
    // arrived after archiving. Only the snapshot can prove their prior order.
    const archived = this.appendArchivedSyntheticHistory(snapshot, synthetic.replay);
    const restored = mergeAcpSyntheticHistory(provider, synthetic.replay, positions);
    if (!sameAcpVisibleHistory(archived, restored)) {
      throw new Error("Antigravity did not reproduce the archived transcript.");
    }
    const changes = [...positions].filter(([id, key]) => synthetic.positions.get(id) !== key);
    if (changes.length > 0) {
      store.appendUpdate({
        backendId: session.backendId, sessionId: session.sessionId, receivedAt: Date.now(),
        update: { kind: ACP_SYNTHETIC_ARCHIVE_POSITIONS, positions: changes, _meta: { pwragentSynthetic: true } },
      });
    }
  }

  private appendArchivedSyntheticHistory(
    snapshot: AppServerThreadReplay,
    synthetic: AppServerThreadReplay,
  ): AppServerThreadReplay {
    const positions = archivedAcpSyntheticPositions(snapshot, snapshot, synthetic);
    return mergeAcpSyntheticHistory(snapshot, synthetic, positions);
  }

  private readSyntheticHistory(
    session: AcpSessionMetadata,
    records: AcpRolloutRecord[],
  ): { replay: AppServerThreadReplay; positions: Map<string, string | null> } {
    const normalizer = new AcpSessionReplayNormalizer(
      acpSessionReplayNormalizerOptions(session.backendId, session.cwd),
    );
    const positions = new Map<string, string | null>();
    for (const { update, receivedAt } of records) {
      if (!isPwrAgentSyntheticAcpUpdate(update)) continue;
      if (update.kind === ACP_SYNTHETIC_ARCHIVE_POSITIONS) {
        addAcpSyntheticArchivePositions(update, positions);
      } else {
        normalizer.apply({ sessionId: session.sessionId, receivedAt, update });
      }
    }
    return { replay: normalizer.replay(), positions };
  }

  private mergeReplayWithSyntheticHistory(
    session: AcpSessionMetadata,
    replay: AppServerThreadReplay,
    tail?: PassiveTail,
    client?: AcpRuntimeClient,
    observation?: AcpReplayReadObservation,
  ): AppServerThreadReplay {
    const projectionStartedAt = performance.now();
    const { overlays, overlayCut, overlayCount, cacheable } = this.resolveOverlayCut(session, tail);
    const ownerId = this.ownerIdForClient(client);
    const revision = client?.readReplayRevision?.(session.sessionId);
    if (observation) {
      if (ownerId !== undefined) observation.ownerId = ownerId;
      if (revision) {
        observation.sessionGeneration = revision.sessionGeneration;
        observation.normalizerRevision = revision.normalizerRevision;
        observation.cancelDelivered = revision.cancelDelivered;
      }
    }
    const canUseCache = Boolean(
      cacheable
      && ownerId !== undefined
      && revision !== undefined
      && !revision.loading,
    );
    if (canUseCache && revision && ownerId !== undefined) {
      const cached = this.readCachedProjectedReplay({
        session,
        replay,
        revision,
        ownerId,
        overlayCut,
      });
      if (cached) {
        if (observation) {
          observation.overlayCut = overlayCut;
          observation.overlayCount = overlayCount;
          observation.projectionMode = "cache-hit";
          observation.projectionReused = true;
          observation.projectionElapsedMs = performance.now() - projectionStartedAt;
          observation.projectionVisits = 0;
          observation.entries = cached.entries.length;
          observation.messages = cached.messages.length;
        }
        return cached;
      }
    }

    if (!overlays.length) {
      // Turn inference leaves explicit turns alone. Its backward timestamp
      // clamp cannot affect a monotone suffix. Only a head read may skip
      // the prefix, and only the selected rows leave this adapter.
      if (tail?.headItems) {
        let next = Infinity;
        const start = Math.max(0, replay.entries.length - tail.headItems);
        let visited = 0;
        let needsFullInfer = false;
        for (let i = replay.entries.length - 1; i >= start; i--) {
          visited += 1;
          const entry = replay.entries[i];
          if (!entry.turn || (entry.createdAt !== undefined && entry.createdAt > next)) {
            needsFullInfer = true;
            break;
          }
          next = entry.createdAt ?? next;
        }
        if (!needsFullInfer) {
          if (observation) {
            observation.overlayCut = overlayCut;
            observation.overlayCount = overlayCount;
            observation.projectionMode = "passive-tail-fast";
            observation.projectionReused = false;
            observation.projectionElapsedMs = performance.now() - projectionStartedAt;
            observation.projectionVisits = visited;
            observation.entries = replay.entries.length;
            observation.messages = replay.messages.length;
          }
          return replay;
        }
      }
      const inferred = inferAcpReplayTurns(replay);
      const result = canUseCache && revision && ownerId !== undefined
        ? this.storeCachedProjectedReplay({
            session,
            replay,
            projected: inferred,
            revision,
            ownerId,
            overlayCut,
          })
        : inferred;
      if (observation) {
        observation.overlayCut = overlayCut;
        observation.overlayCount = overlayCount;
        observation.projectionMode = "full-infer";
        observation.projectionReused = false;
        observation.projectionElapsedMs = performance.now() - projectionStartedAt;
        observation.projectionVisits = replay.entries.length;
        observation.entries = result.entries.length;
        observation.messages = result.messages.length;
      }
      return result;
    }

    const { previous } = acpWorkspaceHistory(overlays, antigravityWorkspaceAgentSessionId(session));
    const synthetic = this.readSyntheticHistory(session, overlays);
    const combined = mergeAcpSyntheticHistory(
      prependAcpWorkspaceHistory(previous, replay), synthetic.replay, synthetic.positions,
    );
    const inferred = inferAcpReplayTurns(combined);
    const result = canUseCache && revision && ownerId !== undefined
      ? this.storeCachedProjectedReplay({
          session,
          replay,
          projected: inferred,
          revision,
          ownerId,
          overlayCut,
        })
      : inferred;
    if (observation) {
      observation.overlayCut = overlayCut;
      observation.overlayCount = overlayCount;
      observation.projectionMode = "overlay-merge";
      observation.projectionReused = false;
      observation.projectionElapsedMs = performance.now() - projectionStartedAt;
      observation.projectionVisits = combined.entries.length;
      observation.entries = result.entries.length;
      observation.messages = result.messages.length;
    }
    return result;
  }

  private providerReplayOrRolloutFallback(params: {
    backend: AcpBackendId;
    client?: AcpRuntimeClient;
    observation?: AcpReplayReadObservation;
    observedSessionHistoryReplay?: boolean;
    replay: AppServerThreadReplay;
    session: AcpSessionMetadata;
  }): AppServerThreadReplay {
    const { backend, client, observation, replay, session } = params;

    // ACP agents commonly replay the transcript as session/update
    // notifications during session/load rather than advertising
    // sessionHistoryReplay. Prefer a replay that the client observed, but
    // retain the advertised flag and rollout fallback for older providers and
    // Gemini's non-transcript session_context bootstrap.
    const supportsHistoryReplay =
      params.observedSessionHistoryReplay === true ||
      acpRuntimeSupportsSessionHistoryReplay(
        this.getInstalledAgent(backend)?.runtimeCapabilities,
      );
    if (!supportsHistoryReplay) {
      const projectionStartedAt = performance.now();
      const rolloutReplay =
        this.acpRolloutStore?.readReplay({
          backendId: session.backendId,
          sessionId: session.sessionId,
          cwd: session.cwd,
          workspaceAgentSessionId: antigravityWorkspaceAgentSessionId(session),
          replayKit: this.replayKit,
        }) ?? new AcpSessionReplayNormalizer().replay();
      if (rolloutReplay.entries.length > 0) {
        if (observation) {
          observation.wakeDisposition = "provider-load";
          observation.source = "rollout-preferred-no-history-replay";
          observation.projectionMode = "rollout";
          observation.projectionElapsedMs = performance.now() - projectionStartedAt;
          observation.projectionVisits = rolloutReplay.entries.length;
          observation.entries = rolloutReplay.entries.length;
          observation.messages = rolloutReplay.messages.length;
        }
        this.logSessionReplaySource({
          backend,
          entries: rolloutReplay.entries.length,
          messages: rolloutReplay.messages.length,
          providerEntries: replay.entries.length,
          providerMessages: replay.messages.length,
          sessionId: session.sessionId,
          source: "rollout-preferred-no-history-replay",
          observation,
        });
        return {
          ...rolloutReplay,
          threadStatus: acpSessionThreadStatus(session.status),
        };
      }
      // No rollout yet (e.g. a brand-new session opened before any turn
      // persisted) — fall back to whatever the provider gave us.
      if (observation) {
        observation.wakeDisposition = "provider-load";
        observation.source = "provider-no-rollout-no-history-replay";
        observation.entries = replay.entries.length;
        observation.messages = replay.messages.length;
      }
      this.logSessionReplaySource({
        backend,
        entries: replay.entries.length,
        messages: replay.messages.length,
        sessionId: session.sessionId,
        source: "provider-no-rollout-no-history-replay",
        observation,
      });
      return replay;
    }

    if (replay.entries.length > 0 || !acpSessionHasConversationHistory(session)) {
      const source =
        replay.entries.length > 0
          ? "provider-session-load"
          : "provider-session-load-empty";
      if (observation) {
        observation.wakeDisposition = "provider-load";
        observation.source = source;
      }
      const merged = this.mergeReplayWithSyntheticHistory(session, replay, undefined, client, observation);
      this.logSessionReplaySource({
        backend,
        entries: merged.entries.length,
        messages: merged.messages.length,
        sessionId: session.sessionId,
        source,
        observation,
      });
      return merged;
    }

    const projectionStartedAt = performance.now();
    const rolloutReplay =
      this.acpRolloutStore?.readReplay({
        backendId: session.backendId,
        sessionId: session.sessionId,
        cwd: session.cwd,
        workspaceAgentSessionId: antigravityWorkspaceAgentSessionId(session),
        replayKit: this.replayKit,
      }) ?? new AcpSessionReplayNormalizer().replay();
    if (rolloutReplay.entries.length === 0) {
      if (observation) {
        observation.wakeDisposition = "provider-load";
        observation.source = "provider-session-load-empty-no-rollout";
      }
      const merged = this.mergeReplayWithSyntheticHistory(session, replay, undefined, client, observation);
      this.logSessionReplaySource({
        backend,
        entries: merged.entries.length,
        messages: merged.messages.length,
        sessionId: session.sessionId,
        source: "provider-session-load-empty-no-rollout",
        observation,
      });
      return merged;
    }

    if (observation) {
      observation.wakeDisposition = "provider-load";
      observation.source = "rollout-provider-empty";
      observation.projectionMode = "rollout";
      observation.projectionElapsedMs = performance.now() - projectionStartedAt;
      observation.projectionVisits = rolloutReplay.entries.length;
      observation.entries = rolloutReplay.entries.length;
      observation.messages = rolloutReplay.messages.length;
    }
    this.logSessionReplaySource({
      backend,
      entries: rolloutReplay.entries.length,
      messages: rolloutReplay.messages.length,
      providerEntries: replay.entries.length,
      providerMessages: replay.messages.length,
      sessionId: session.sessionId,
      source: "rollout-provider-empty",
      observation,
    });
    return {
      ...rolloutReplay,
      threadStatus: acpSessionThreadStatus(session.status),
    };
  }

  private loadFailureReplayOrRolloutFallback(params: {
    backend: AcpBackendId;
    error: unknown;
    observation?: AcpReplayReadObservation;
    session: AcpSessionMetadata;
  }): AppServerThreadReplay {
    const projectionStartedAt = performance.now();
    const rolloutReplay =
      this.acpRolloutStore?.readReplay({
        backendId: params.session.backendId,
        sessionId: params.session.sessionId,
        cwd: params.session.cwd,
        workspaceAgentSessionId: antigravityWorkspaceAgentSessionId(params.session),
        replayKit: this.replayKit,
      }) ?? new AcpSessionReplayNormalizer().replay();
    if (rolloutReplay.entries.length > 0) {
      if (params.observation) {
        params.observation.wakeDisposition = "load-failed-rollout";
        params.observation.source = "rollout-session-load-failed";
        params.observation.projectionMode = "rollout";
        params.observation.projectionElapsedMs = performance.now() - projectionStartedAt;
        params.observation.projectionVisits = rolloutReplay.entries.length;
        params.observation.entries = rolloutReplay.entries.length;
        params.observation.messages = rolloutReplay.messages.length;
      }
      this.logSessionReplaySource({
        backend: params.backend,
        entries: rolloutReplay.entries.length,
        messages: rolloutReplay.messages.length,
        sessionId: params.session.sessionId,
        source: "rollout-session-load-failed",
        observation: params.observation,
      });
      return {
        ...rolloutReplay,
        threadStatus: acpSessionThreadStatus(params.session.status),
      };
    }

    const replay = acpSessionLoadFallbackReplay(params.session, params.error);
    if (params.observation) {
      params.observation.wakeDisposition = "load-failed-rollout";
      params.observation.source = "session-load-failed";
      params.observation.entries = replay.entries.length;
      params.observation.messages = replay.messages.length;
    }
    this.logSessionReplaySource({
      backend: params.backend,
      entries: replay.entries.length,
      messages: replay.messages.length,
      sessionId: params.session.sessionId,
      source: "session-load-failed",
      observation: params.observation,
    });
    return replay;
  }

  private logSessionReplaySource(params: {
    backend: AcpBackendId;
    entries: number;
    messages: number;
    providerEntries?: number;
    providerMessages?: number;
    sessionId: string;
    source: string;
    observation?: AcpReplayReadObservation;
  }): void {
    const { observation, ...base } = params;
    const scope = currentAcpReplayReadScope();
    acpBackendAdapterLog.info("acp_session_replay_source", {
      ...base,
      ...(scope ? {
        caller: scope.caller,
        ...(scope.resource ? { resource: scope.resource } : {}),
        ...(scope.hasLimit ? { hasLimit: true } : {}),
        ...(scope.hasBefore ? { hasBefore: true } : {}),
        ...(scope.hasAt ? { hasAt: true } : {}),
      } : {}),
      ...(observation ? {
        route: observation.route,
        allowProviderWake: observation.allowProviderWake,
        wakeDisposition: observation.wakeDisposition,
        ...(observation.ownerId !== undefined ? { ownerId: observation.ownerId } : {}),
        ...(observation.sessionGeneration !== undefined ? { sessionGeneration: observation.sessionGeneration } : {}),
        ...(observation.normalizerRevision !== undefined ? { normalizerRevision: observation.normalizerRevision } : {}),
        overlayCut: observation.overlayCut,
        projectionMode: observation.projectionMode,
        projectionReused: observation.projectionReused,
        projectionElapsedMs: Math.round(observation.projectionElapsedMs * 1_000) / 1_000,
        projectionVisits: observation.projectionVisits,
      } : {}),
    });
  }

  async resolveInstalledAgent(
    backend: AcpBackendId,
  ): Promise<AcpInstalledAgentRecord> {
    const agent = (await this.listAvailableAgents()).find(
      (candidate) => candidate.backendId === backend,
    );
    if (!agent) {
      throw new Error(`ACP backend is not installed: ${backend}`);
    }
    if (this.invalidatedProviderRegistryIds.has(agent.registryId)) {
      if (!this.isRuntimeSelectionCurrent(agent)) {
        throw new Error(
          `ACP provider configuration changed for ${backend}. Refresh this provider in Settings before starting new work.`,
        );
      }
      this.invalidatedProviderRegistryIds.delete(agent.registryId);
    }
    if (agent.installStatus !== "installed") {
      throw new Error(`ACP backend is not installed: ${backend}`);
    }
    if (agent.authStatus !== "not-required" && agent.authStatus !== "authenticated") {
      throw new Error(`ACP backend authentication required: ${backend}`);
    }
    if (agent.registryId === "grok") {
      const actionRequired = installedAcpRecordActionRequiredMessage(agent);
      if (actionRequired) {
        throw new Error(actionRequired);
      }
    }
    return recoverLegacyAntigravitySelection(agent);
  }

  private isRuntimeSelectionCurrent(agent: AcpInstalledAgentRecord): boolean {
    if (!this.invalidatedProviderRegistryIds.has(agent.registryId)) return true;
    const fingerprint = this.resolveProviderDependencyFingerprint?.(agent.registryId);
    return !!fingerprint && agent.configDependencyFingerprint === fingerprint;
  }

  /**
   * One prompt in a session on an agent process of its own, closed when the
   * run ends. See acp-ephemeral-prompt.ts for why the pooled client cannot
   * host it. The process is killed on every outcome, a timeout included.
   */
  async runEphemeralPrompt(
    backend: AcpBackendId,
    request: AcpEphemeralPromptRequest,
  ): Promise<AcpEphemeralPromptResult> {
    if (this.closed) {
      throw new Error("ACP backend adapter is closed");
    }
    this.options.assertOwnerAdmission?.();
    this.assertQuotaAvailable(backend, undefined, request.model);
    const drained = Promise.withResolvers<{ error?: unknown }>();
    const run: AcpEphemeralRun = { drained: drained.promise };
    let observeQuota: AcpPromptQuotaObserver | undefined;
    this.ephemeralRuns.add(run);
    try {
      const agent = await this.resolveInstalledAgent(backend);
      if (this.closed) throw new Error("ACP backend adapter is closed");
      if (request.allowPrompt?.() === false) throw new Error("The helper provider was disabled.");
      if (!agent.launchDescriptor) {
        throw new Error(`ACP backend ${backend} has no launch descriptor`);
      }
      run.transport = this.createAcpTransport?.(agent)
        ?? new AcpStdioJsonRpcTransport({
          launchDescriptor: agent.launchDescriptor,
          ...(this.resolveBaseEnv ? { resolveBaseEnv: this.resolveBaseEnv } : {}),
          ...this.providerEnvTransportOptions(backend, true),
          ...(backend === "acp:opencode" && this.options.resolveOpenCodeRuntimeConfig
            ? {
                resolveOpenCodeRuntimeConfig: () => this.recordOpenCodeRuntimeConfig(
                  this.options.runtimePolicy?.executionModes[0] ?? "default",
                ),
              }
            : {}),
          ...(backend === "acp:opencode" && this.options.runtimePolicy
            ? { enforceOpenCodeRuntimeConfig: true }
            : {}),
          observer: createProtocolLogObserverFromEnv({ backend }),
        });
      if (this.closed) throw new Error("ACP backend adapter is closed");
      const result = await runAcpEphemeralPrompt(run.transport, {
        ...request,
        backend,
        allowPrompt: (model) => {
          this.assertQuotaAvailable(backend, undefined, model);
          if (request.allowPrompt?.() === false) return false;
          observeQuota = this.captureQuotaObserver(backend, undefined, model);
          return true;
        },
      });
      const until = observeQuota?.({ text: result.text });
      if (until !== undefined) throw new Error(`Provider quota exhausted. Try again at ${new Date(until).toISOString()}.`);
      return result;
    } catch (error) {
      observeQuota?.({ error });
      throw error;
    } finally {
      await this.drainEphemeralRun(run, drained.resolve);
    }
  }

  private snapshotReaders = 0;
  private brainTranscriptReaders = 0;

  async readAntigravitySubAgent(
    parentThreadId: string,
    launch: string,
    card: Pick<AcpSubAgentCard, "status" | "agentName"> & {
      agentRole?: string;
      displayTitle?: string;
      task?: string;
      createdAt?: number;
      monitorThreadId?: string;
    },
    view: AntigravityTranscriptView | undefined,
    readCard: () => Promise<typeof card>,
  ): Promise<AppServerThreadReplay> {
    const backend = "acp:antigravity";
    const parent = this.getSession(backend, parentThreadId);
    const cwd = parent?.antigravityPrimaryCwd ?? parent?.cwd;
    if (!parent || parent.hidden || !cwd || this.closed) throw new Error("The parent conversation is unavailable.");
    const parentId = parent.agentSessionId ?? parentThreadId;
    const tracker = () => this.subAgentSessions.get(`${backend}:${parentThreadId}`)?.tracker;
    const owner = () => this.findSessionOwner(backend, parentThreadId) ?? this.acpClients.get(backend);
    const registered = (id: string) => !!this.getSession(backend, id)
      || !!this.acpSessionStore?.listSessions?.(backend).some(session =>
        session.agentSessionId?.toLowerCase() === id || session.sessionId.toLowerCase() === id);
    let latestCard = card;
    const assertParentAvailable = () => {
      const current = this.getSession(backend, parentThreadId);
      if (this.closed || !current || current.hidden || (current.agentSessionId ?? parentThreadId) !== parentId
        || (current.antigravityPrimaryCwd ?? current.cwd) !== cwd) {
        throw new Error("The parent conversation is unavailable.");
      }
      return current;
    };
    const assertIdle = (workerId?: string) => {
      const current = assertParentAvailable();
      const entry = owner();
      if ((current.status !== "idle" && current.status !== "failed")
        || !isTerminalStatus(latestCard.status)
        || tracker()?.activeCount() || entry?.leases?.has(parentThreadId)
        || entry?.client.hasActiveSessionWork?.(parentThreadId)
        || (workerId && entry?.client.hasActiveAntigravityWorker?.(parentThreadId, workerId))) {
        throw new AntigravityTranscriptFallbackError("The parent or sub-agent is active. Try again when both are idle.");
      }
    };
    // Reading or loading the parent's transcript holds this lock and a session
    // lease. Wait for it here, so that it doesn't count as an active turn.
    const whenIdle = <T>(task: () => T): Promise<T> =>
      this.environmentClientLocks.run(JSON.stringify([backend, parentThreadId]), async () => {
        assertIdle();
        return task();
      });
    try {
      await whenIdle(() => undefined);
      return await readAntigravityWorker({
        parent: parentId,
        ownerLink: async role => {
          // Warm owners already hold the launch evidence. Cold history belongs
          // to the regular owner too, never to a second transcript process.
          await withAcpReplayReadScope(
            { caller: "internal-subagent", resource: "replay" },
            () => this.readReplay(backend, parentThreadId),
            { overrideCaller: true },
          );
          return await whenIdle(() => owner()?.client.antigravityLaunchLink?.(parentThreadId, launch, role));
        },
        role: card.agentName,
        parentTitle: parent.title,
        cwd,
        conversationId: card.monitorThreadId ?? tracker()?.transcriptIdForLaunch(launch) ?? view?.confirmedId,
        registered,
        confirmLink: view?.confirmLink,
        // A new turn takes this same lock before acquiring its session lease.
        // Keep it through transport close, never across operator confirmation.
        load: (id, observe) => this.environmentClientLocks.run(JSON.stringify([backend, parentThreadId]), async () => {
          assertIdle(id);
          if (this.snapshotReaders >= 2) {
            throw new AntigravityTranscriptFallbackError("Antigravity is loading other transcripts. Try again shortly.");
          }
          this.options.assertOwnerAdmission?.();
          this.snapshotReaders++;
          const drained = Promise.withResolvers<{ error?: unknown }>();
          const run: AcpEphemeralRun = { drained: drained.promise };
          this.ephemeralRuns.add(run);
          try {
            const agent = withAntigravityAccess(await this.resolveInstalledAgent(backend), "default");
            if (this.closed || !agent.launchDescriptor) throw new Error("Antigravity is unavailable.");
            run.transport = this.createAcpTransport?.(agent) ?? new AcpStdioJsonRpcTransport({
              launchDescriptor: agent.launchDescriptor,
              ...(this.resolveBaseEnv ? { resolveBaseEnv: this.resolveBaseEnv } : {}),
              ...this.providerEnvTransportOptions(backend, true),
            });
            await loadAntigravitySnapshot(run.transport, cwd, id, observe, async () => {
              // The operator prompt and process initialization can both outlive
              // the original card. Verify card/parent/thread identity before
              // classifying active status as fallback-eligible.
              const latest = await readCard();
              if (latest.agentName !== card.agentName || latest.monitorThreadId?.toLowerCase() !== card.monitorThreadId?.toLowerCase()) {
                throw new Error("The sub-agent changed. Open its transcript again.");
              }
              assertParentAvailable();
              if (registered(id)) throw new Error("This conversation is now a separate thread.");
              latestCard = latest;
              if (!isTerminalStatus(latest.status)) {
                throw new AntigravityTranscriptFallbackError("The sub-agent is active. Try again when it is idle.");
              }
              assertIdle(id);
            });
          } finally {
            this.snapshotReaders--;
            await this.drainEphemeralRun(run, drained.resolve);
          }
        }),
      });
    } catch (error) {
      if (!(error instanceof AntigravityTranscriptFallbackError)) {
        throw error;
      }
      assertParentAvailable();
      if (this.brainTranscriptReaders >= 4) {
        throw error;
      }
      this.brainTranscriptReaders++;
      let replay: AppServerThreadReplay;
      try {
        const baseEnv = await this.resolveBaseEnv?.();
        const currentParent = assertParentAvailable();
        const homeDir = baseEnv?.HOME?.trim() || baseEnv?.USERPROFILE?.trim() || undefined;
        const resolvedCandidate = latestCard.monitorThreadId
          ?? tracker()?.transcriptIdForLaunch(launch)
          ?? view?.confirmedId;
        const running = !isTerminalStatus(latestCard.status)
          || Boolean(
            resolvedCandidate
            && owner()?.client.hasActiveAntigravityWorker?.(parentThreadId, resolvedCandidate),
          );
        replay = await readAntigravitySubAgentTranscript({
          parentIds: [...(currentParent.agentSessionId ? [currentParent.agentSessionId] : []), parentThreadId],
          subAgentId: resolvedCandidate ?? launch,
          card: latestCard,
          running,
          ...(homeDir ? { homeDir } : {}),
          isRegisteredConversation: registered,
        });
      } catch (fallbackError) {
        if (fallbackError instanceof AntigravitySeparateThreadError) {
          throw fallbackError;
        }
        assertParentAvailable();
        throw error;
      } finally {
        this.brainTranscriptReaders--;
      }
      assertParentAvailable();
      return replay;
    }
  }

  private async drainEphemeralRun(
    run: AcpEphemeralRun,
    settle: (result: { error?: unknown }) => void,
  ): Promise<void> {
    try {
      await this.closeEphemeralTransport(run);
      this.ephemeralRuns.delete(run);
      settle({});
    } catch (error) {
      // Keep failed cleanup visible to adapter shutdown and the profile owner.
      settle({ error });
      throw error;
    }
  }

  private closeEphemeralTransport(run: AcpEphemeralRun): Promise<void> | undefined {
    if (run.transport) {
      run.closePromise ??= Promise.resolve().then(() => run.transport!.close?.());
    }
    return run.closePromise;
  }

  async supportsLiveWorkspaceHandoff(backend: AcpBackendId): Promise<boolean> {
    const agent = await this.resolveInstalledAgent(backend);
    return effectiveAcpAgentCapabilities(agent).liveWorkspaceHandoff;
  }

  supportsManagedReview(backend: AcpBackendId): boolean {
    const agent = this.getInstalledAgent(backend);
    return Boolean(agent && effectiveAcpAgentCapabilities(agent).managedReview);
  }

  async listAvailableAgents(): Promise<AcpInstalledAgentRecord[]> {
    const durable = (this.acpAgentStore?.listInstalledAgents() ?? [])
      .map(normalizeInstalledAcpAgent)
      .filter((agent) => !isBannedAcpRegistryId(agent.registryId));
    if (this.localAgentSnapshot.length === 0) return durable;
    const durableByBackend = new Map(
      durable.map((agent) => [agent.backendId, agent]),
    );
    const current = this.localAgentSnapshot.map((agent) => {
      const durableAgent = durableByBackend.get(agent.backendId);
      durableByBackend.delete(agent.backendId);
      // Settings discovery persists a verified replacement before runtime
      // surfaces read it. A strictly newer durable observation must win even
      // when the launch identity changed; an explicit adapter discovery at
      // the same or a newer revision remains authoritative. This also keeps
      // compatibility diagnostics from being masked by an older usable
      // runtime record. resolveClient retains an active owner or replaces an
      // idle one at the normal ownership boundary.
      return durableAgent
        && (
          acpAgentLaunchIdentity(durableAgent) === acpAgentLaunchIdentity(agent)
          || durableAgent.updatedAt > agent.updatedAt
        )
        ? durableAgent
        : agent;
    });
    return [...current, ...durableByBackend.values()];
  }

  async discoverAvailableAgents(
    permit: ProviderDiscoveryPermit,
  ): Promise<AcpInstalledAgentRecord[]> {
    assertProviderDiscoveryPermit(permit);
    while (true) {
      const discovery = await this.readLocalAgentsOnce();
      if (discovery.revision !== this.localAcpAgentsRevision) {
        continue;
      }
      // Keep the revision check and all consumption synchronous. An
      // invalidation queued after discovery settles must run before this
      // point or after stale results have been fully merged and persisted.
      // Only the startup probe asks which agents were known before this pass.
      const recordedBackendIds = permit.intent === "startup"
        ? new Set(
            (this.acpAgentStore?.listInstalledAgents() ?? []).map(
              (agent) => agent.backendId,
            ),
          )
        : undefined;
      const agents = this.mergeAndPersistDiscoveredAgents(discovery.agents);
      for (const agent of agents) {
        if (agent.registryId === "grok" && agent.installStatus === "installed") {
          this.refreshGrokUpdateStatusInBackground(agent);
        }
      }
      if (recordedBackendIds) {
        const discoveredBackendIds = new Set(
          discovery.agents.map((agent) => agent.backendId),
        );
        const standardProbes: AcpInstalledAgentRecord[] = [];
        const outpostOpenCodeProbes: AcpInstalledAgentRecord[] = [];
        for (const agent of agents) {
          if (
            !discoveredBackendIds.has(agent.backendId)
            || !(this.isAcpAgentEnabled?.(agent.registryId) ?? true)
          ) {
            continue;
          }
          if (
            this.options.runtimePolicy
            && agent.backendId === "acp:opencode"
            && agent.installStatus === "installed"
            && agent.launchDescriptor !== undefined
          ) {
            // A headless Outpost has no Settings UI to trigger the first
            // capability probe, and its provider catalog may have changed
            // while stopped. Probe the opted-in OpenCode runtime on startup.
            outpostOpenCodeProbes.push(agent);
          } else if (
            shouldProbeAcpCapabilitiesAfterRuntimeChange(
              agent,
              recordedBackendIds.has(agent.backendId),
            )
          ) {
            standardProbes.push(agent);
          }
        }
        if (standardProbes.length > 0) {
          this.probeChangedRuntimesInBackground(standardProbes);
        }
        if (outpostOpenCodeProbes.length > 0) {
          this.probeChangedRuntimesInBackground(outpostOpenCodeProbes, true);
        }
      }
      return agents;
    }
  }

  async refreshManagedAntigravityCatalog(command: string): Promise<void> {
    const agent = this.acpAgentStore?.getInstalledAgent("acp:antigravity");
    const launch = agent?.launchDescriptor;
    if (!agent || !launch?.managedAntigravityFallback || !shouldProbeAcpCapabilitiesAfterRuntimeChange(agent, true)) {
      return;
    }
    if (launch.command !== command) {
      const baseEnv = (await this.resolveBaseEnv?.()) ?? await resolveHostSpawnEnv();
      const [selected, installed] = await Promise.all([
        resolveAntigravityCommandPath(launch.command, { cwd: launch.cwd, env: { ...baseEnv, ...launch.env } }),
        resolveAntigravityCommandPath(command, { env: baseEnv }),
      ]);
      if (!selected || selected !== installed) return;
    }
    this.probeChangedRuntimesInBackground([agent]);
  }

  private requestAntigravityCatalogProbe(agent: AcpInstalledAgentRecord, cause: "session" | "unknown-model"): void {
    if (this.closed || !this.runtimeCapabilityProbe) return;
    let gap: string | undefined;
    if (cause === "session") {
      const missing = agent.runtimeCapabilities?.models?.availableModels.filter(model =>
        model.supportsReasoning !== false && model.reasoningEfforts === undefined);
      if (!missing?.length) {
        this.lastAntigravityCatalogGap = undefined;
        return;
      }
      // Some selectors resist inspection. Repeated replies with the same
      // unanswered IDs should not keep relaunching the CLI.
      gap = JSON.stringify([agent.version, agent.configDependencyFingerprint, acpAgentLaunchIdentity(agent), missing.map(model => model.id).sort()]);
      if (gap === this.lastAntigravityCatalogGap) return;
    }
    const delay = this.nextAntigravityCatalogProbeAt - Date.now();
    if (this.probingAntigravity || delay > 0) {
      // Recheck a newly observed gap after the running probe and cooldown.
      // Read the latest catalog then, even if the session has since gone idle.
      if (cause === "unknown-model") this.deferredUnknownModel = true;
      if (!this.deferredCatalogProbe) {
        this.deferredCatalogProbe = setTimeout(() => {
          void this.recheckAntigravityCatalog().catch(error => {
            acpBackendAdapterLog.warn("antigravity_catalog_recheck_failed", { error: String(error) });
          });
        }, Math.max(0, delay));
        this.deferredCatalogProbe.unref();
      }
      return;
    }
    if (gap) this.lastAntigravityCatalogGap = gap;
    this.probeChangedRuntimesInBackground([agent], true);
  }

  private async recheckAntigravityCatalog(): Promise<void> {
    await this.backgroundCapabilityProbe;
    this.deferredCatalogProbe = undefined;
    if (this.closed) return;
    const agent = this.acpAgentStore?.getInstalledAgent("acp:antigravity");
    const cause = this.deferredUnknownModel ? "unknown-model" : "session";
    this.deferredUnknownModel = false;
    if (agent) this.requestAntigravityCatalogProbe(agent, cause);
  }

  private probeChangedRuntimesInBackground(
    agents: AcpInstalledAgentRecord[],
    catalogDrift = false,
  ): void {
    const probe = this.runtimeCapabilityProbe;
    if (!probe || this.closed) return;
    for (const agent of agents) {
      this.pendingCapabilityProbes.set(agent.backendId, { agent, catalogDrift });
    }
    if (this.backgroundCapabilityProbe || this.pendingCapabilityProbes.size === 0) return;

    // Each probe launches an agent process. A managed update can queue the
    // replacement while a startup probe is still running.
    this.backgroundCapabilityProbe = (async () => {
      for (const [backend, request] of this.pendingCapabilityProbes) {
        this.pendingCapabilityProbes.delete(backend);
        await this.probeChangedRuntime(request.agent, probe, request.catalogDrift);
      }
    })().finally(() => {
      this.backgroundCapabilityProbe = undefined;
      this.probeChangedRuntimesInBackground([]);
    });
  }

  private async probeChangedRuntime(
    agent: AcpInstalledAgentRecord,
    probe: AcpRuntimeCapabilityProbe,
    catalogDrift: boolean,
  ): Promise<void> {
    // Settings or a newer runtime can replace the record while discovery runs.
    const readSameRuntime = () => {
      const current = this.acpAgentStore?.getInstalledAgent(agent.backendId);
      return current
        && !this.closed
        && (this.isAcpAgentEnabled?.(agent.registryId) ?? true)
        && this.isRuntimeSelectionCurrent(current)
        && current.installStatus === "installed"
        && current.launchDescriptor !== undefined
        && current.version === agent.version
        && current.configDependencyFingerprint === agent.configDependencyFingerprint
        && acpAgentLaunchIdentity(current) === acpAgentLaunchIdentity(agent)
        ? current : undefined;
    };
    const readEligibleRuntime = () => {
      const current = readSameRuntime();
      return current
        && (catalogDrift
          ? !acpDiscoveryActionRequiredMessage(current.registryId, current.lastDiscoveryError)
          : shouldProbeAcpCapabilitiesAfterRuntimeChange(current, true))
        ? current : undefined;
    };
    try {
      const before = readEligibleRuntime();
      if (!before) return;
      const antigravity = agent.backendId === "acp:antigravity";
      const opencode = agent.backendId === "acp:opencode";
      const openCodeGeneration = opencode ? this.openCodeConfigGeneration : undefined;
      const revision = this.antigravityCatalogRevision;
      if (antigravity) this.probingAntigravity = true;
      if (antigravity && catalogDrift) this.nextAntigravityCatalogProbeAt = Date.now() + ANTIGRAVITY_CATALOG_REPROBE_INTERVAL_MS;
      const signal = catalogDrift
        ? AbortSignal.any([this.capabilityProbeShutdown.signal, AbortSignal.timeout(ANTIGRAVITY_CATALOG_REPROBE_TIMEOUT_MS)])
        : this.capabilityProbeShutdown.signal;
      const canPersist = () => {
        if (signal.aborted) return false;
        const current = readSameRuntime();
        return current !== undefined
          && current.lastDiscoveredAt === before.lastDiscoveredAt
          && acpDiscoveryActionRequiredMessage(current.registryId, current.lastDiscoveryError) === undefined;
      };
      const probed = await probe(before, canPersist, signal);
      if (antigravity && catalogDrift && (signal.aborted || probed.lastDiscoveryError)) this.lastAntigravityCatalogGap = undefined;
      if (signal.aborted) return;
      if (opencode && openCodeGeneration !== this.openCodeConfigGeneration) {
        const latest = this.acpAgentStore?.getInstalledAgent(agent.backendId);
        if (latest && latest.installStatus === "installed" && latest.launchDescriptor) {
          this.pendingCapabilityProbes.set(latest.backendId, { agent: latest, catalogDrift: true });
        }
        return;
      }
      const current = readSameRuntime();
      if (!current || probed === before || current.lastDiscoveredAt !== before.lastDiscoveredAt) return;
      const definitiveGrokRejection =
        agent.registryId === "grok"
        && acpDiscoveryActionRequiredMessage(agent.registryId, probed.lastDiscoveryError) !== undefined;
      const freshStartupSuccess =
        probed.lastDiscoveredAt !== undefined && probed.lastDiscoveryError === undefined;
      const currentHasActionRequired =
        acpDiscoveryActionRequiredMessage(current.registryId, current.lastDiscoveryError) !== undefined;
      if (current.lastDiscoveryError !== before.lastDiscoveryError || !readEligibleRuntime()) {
        // Allow a definitive Grok incompatibility rejection or a fresh
        // successful startup probe to supersede a concurrent transient failure
        // (e.g. a Settings timeout) or a mid-probe live session `initialize`
        // capability write for the same runtime, while never overwriting an
        // already-recorded actionable restriction.
        if ((!definitiveGrokRejection && !freshStartupSuccess) || currentHasActionRequired) {
          return;
        }
      }
      const useCurrentCapabilities = probed.runtimeCapabilities === before.runtimeCapabilities
        && !acpDiscoveryActionRequiredMessage(agent.registryId, probed.lastDiscoveryError);
      let capabilities = useCurrentCapabilities ? current.runtimeCapabilities : probed.runtimeCapabilities;
      if (antigravity && !useCurrentCapabilities && capabilities) {
        if (!capabilities.models?.availableModels.length && !capabilities.configOptions?.some(option => option.category === "model")) {
          capabilities = retainAntigravityModelCatalog(capabilities, current.runtimeCapabilities);
        } else if (revision !== this.antigravityCatalogRevision) {
          // A newer session owns membership and selection. Retain other discoveries from the probe.
          const catalog = withAntigravityModelCatalog(current.runtimeCapabilities, capabilities);
          capabilities = retainAntigravityModelCatalog(capabilities, catalog);
        }
      }
      this.acpAgentStore?.upsertInstalledAgent({
        ...current,
        runtimeCapabilities: capabilities,
        lastDiscoveredAt: probed.lastDiscoveredAt,
        lastDiscoveryError: probed.lastDiscoveryError,
        providerEnvRevision: useCurrentCapabilities ? current.providerEnvRevision : probed.providerEnvRevision,
        updatedAt: Math.max(current.updatedAt, probed.updatedAt),
      });
      acpBackendAdapterLog.info("background_acp_capability_probe_completed", {
        backend: agent.backendId,
        version: agent.version,
        discovered: probed.runtimeCapabilities?.status === "discovered",
        ...(probed.lastDiscoveryError ? { error: probed.lastDiscoveryError } : {}),
      });
      await this.emit({
        backend: agent.backendId,
        notification: {
          method: "backend/acpRuntimeCapabilities/updated",
          params: { backend: agent.backendId },
        },
      });
    } catch (error) {
      if (catalogDrift) this.lastAntigravityCatalogGap = undefined;
      if (this.closed) return;
      acpBackendAdapterLog.warn("background_acp_capability_probe_failed", {
        backend: agent.backendId,
        version: agent.version,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (agent.backendId === "acp:antigravity") this.probingAntigravity = false;
    }
  }

  /**
   * Turn an update's context token count into a fill-only notification,
   * once per change. The window size comes from the update itself
   * (`usage_update`) or from the session's selected model, which is only
   * looked up once the count has actually moved.
   */
  private liveContextWindowNotification(params: {
    agent: AcpInstalledAgentRecord;
    sessionId: string;
    turnId?: string;
    source?: "compaction" | "session";
    update: Record<string, unknown>;
  }): AppServerNotification | undefined {
    const reported = readAcpContextTokens(params.update);
    if (!reported) {
      return undefined;
    }
    const key = [params.agent.backendId, params.sessionId].join(":");
    const previous = this.liveContextWindows.get(key);
    if (
      previous !== undefined
      && previous.source === params.source
      && previous.turnId === params.turnId
      && previous.usedTokens === reported.usedTokens
      && previous.costAmount === reported.cost?.amount
      && previous.costCurrency === reported.cost?.currency
      && (
        reported.modelContextWindow === undefined
        || previous.modelContextWindow === reported.modelContextWindow
      )
    ) {
      return undefined;
    }
    const modelContextWindow =
      reported.modelContextWindow
      ?? this.selectedModelContextWindow(params.agent, params.sessionId);
    // Remember the count even when it cannot be drawn, so an agent that
    // reports no window costs one lookup per change, not one per update.
    this.liveContextWindows.set(key, {
      usedTokens: reported.usedTokens,
      modelContextWindow,
      costAmount: reported.cost?.amount,
      costCurrency: reported.cost?.currency,
      turnId: params.turnId,
      source: params.source,
    });
    const fill = acpContextWindowFill(reported.usedTokens, modelContextWindow);
    if (!fill) {
      return undefined;
    }
    return acpContextWindowNotification({
      threadId: params.sessionId,
      ...(params.turnId ? { turnId: params.turnId } : {}),
      source: params.source,
      fill,
      ...(reported.cost ? { cost: reported.cost } : {}),
    });
  }

  private selectedModelContextWindow(
    agent: AcpInstalledAgentRecord,
    sessionId: string,
  ): number | undefined {
    const current = this.getInstalledAgent(agent.backendId) ?? agent;
    const modelId = selectedAcpModel(
      current,
      this.getSession(agent.backendId, sessionId),
    );
    const modelWindow = current.runtimeCapabilities?.models?.availableModels.find(
      (model) => model.id === modelId,
    )?.contextWindow;
    if (modelWindow !== undefined) return modelWindow;
    if (agent.backendId === "acp:opencode") {
      return openCodeModelContextWindow(this.openCodeLaunchConfig?.config, modelId);
    }
    return undefined;
  }

  private mergeAndPersistDiscoveredAgents(
    agents: AcpInstalledAgentRecord[],
  ): AcpInstalledAgentRecord[] {
    const discoveredAgents = agents
      .map(normalizeInstalledAcpAgent)
      .filter((agent) => !isBannedAcpRegistryId(agent.registryId));
    // Discovery probes are asynchronous and can overlap runtime-capability or
    // update-check writes. Read the durable cache only after discovery, then
    // merge and persist synchronously so those newer fields cannot be rolled
    // back by a snapshot captured before the probe started.
    const installedAgents = (
      this.acpAgentStore?.listInstalledAgents() ?? this.localAgentSnapshot
    ).filter((agent) => !isBannedAcpRegistryId(agent.registryId));
    const installedByBackendId = new Map(
      installedAgents.map((agent) => [agent.backendId, agent]),
    );
    const effectiveDiscoveredAgents = discoveredAgents.map((agent) => {
      const cached = installedByBackendId.get(agent.backendId);
      const sameRuntime =
        agent.installStatus === "installed"
        && cached?.installStatus === "installed"
        && cached.version === agent.version
        && acpAgentLaunchIdentity(cached) === acpAgentLaunchIdentity(agent);
      const clearedObsoleteGrokError = hasObsoleteGrokMissingPermissionModeError(cached);
      const carryCachedCapabilities =
        sameRuntime
        && !clearedObsoleteGrokError
        && hasSupportedCachedGrokCapabilities(cached);
      const carryProbeMetadata =
        carryCachedCapabilities
        && (cached?.runtimeCapabilities !== undefined || cached?.lastDiscoveryError === undefined);
      const retainedDiscoveryError = retainedAcpDiscoveryErrorAfterMerge({
        cached,
        sameRuntime,
        carryCachedCapabilities,
      });
      const runtimeCapabilities = carryCachedCapabilities
        ? cached.runtimeCapabilities
        : retainedManagedAntigravityCatalog(cached, agent);
      return {
        ...agent,
        installedAt: cached?.installedAt ?? agent.installedAt,
        updatedAt:
          sameRuntime && cached
            ? Math.max(agent.updatedAt, cached.updatedAt)
            : agent.updatedAt,
        ...(runtimeCapabilities ? { runtimeCapabilities } : {}),
        ...(carryProbeMetadata && cached?.lastDiscoveredAt !== undefined
          ? { lastDiscoveredAt: cached.lastDiscoveredAt }
          : {}),
        ...(retainedDiscoveryError !== undefined
          ? { lastDiscoveryError: retainedDiscoveryError }
          : {}),
        ...(carryProbeMetadata && cached?.providerEnvRevision !== undefined
          ? { providerEnvRevision: cached.providerEnvRevision }
          : {}),
        // A PwrAgent-supplied Grok build follows the verified GitHub release
        // feed, so a cached vendor-updater result must not ride along with it.
        // Dropping it here keeps a status written while a vendor binary was
        // active from reappearing once the managed build becomes the runtime.
        ...(sameRuntime
          && cached?.update !== undefined
          && !isPwrAgentOwnedGrokRuntime(agent)
          ? { update: cached.update }
          : {}),
        ...(sameRuntime
          && cached?.updateCommand !== undefined
          && !isPwrAgentOwnedGrokRuntime(agent)
          ? { updateCommand: cached.updateCommand }
          : {}),
      };
    });
    for (const agent of effectiveDiscoveredAgents) {
      const cached = installedByBackendId.get(agent.backendId);
      if (!cached || JSON.stringify(cached) !== JSON.stringify(agent)) {
        // Fresh discovery owns launch selection. The durable record is a cache
        // of that result, never an authority that can suppress a new override.
        this.acpAgentStore?.upsertInstalledAgent(agent);
      }
    }
    const discoveredBackendIds = new Set(
      effectiveDiscoveredAgents.map((agent) => agent.backendId),
    );
    const merged = [
      ...effectiveDiscoveredAgents,
      ...installedAgents
        .filter((agent) => !discoveredBackendIds.has(agent.backendId))
        .map(normalizeInstalledAcpAgent),
    ];
    this.localAgentSnapshot = merged;
    return merged;
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      return await this.closePromise;
    }
    this.closed = true;
    this.quotaHolds.close();
    const quotaProbes = [...this.antigravityUsageProbes];
    this.invalidateAntigravityQuota();
    const acpClients = [...this.ownedAcpClients].map(
      ([entry, backend]): [AcpBackendId, AcpClientEntry] => [backend, entry],
    );
    this.acpClients.clear();
    this.projectedReplayCache.clear();
    this.multiSlotSessionOwners.clear();
    this.environmentClients.clear();
    this.environmentFronts.clear();
    this.retainedAcpClients.clear();
    this.acpClientResolutions.clear();
    this.liveToolUpdateResolver.clear();
    this.liveNotificationFingerprints.clear();
    for (const backend of this.providerStatuses.keys()) this.planLimits.forget(backend);
    this.providerStatuses.clear();
    this.unsubscribePlanLimits();
    if (this.ownsPlanLimits) this.planLimits.close();
    this.providerStatusRefreshAttempts.clear();
    this.providerStatusRefreshes.clear();
    this.grokUpdateRefreshes.clear();
    clearTimeout(this.deferredCatalogProbe);
    this.capabilityProbeShutdown.abort();
    this.pendingCapabilityProbes.clear();
    this.liveTurnUsage.clear();
    this.liveContextWindows.clear();
    const subAgentFlushes = this.endAllAcpSubAgents("cancelled");
    this.localAgentSnapshot = [];
    this.closePromise = this.closeResources(acpClients, quotaProbes, subAgentFlushes);
    return await this.closePromise;
  }

  private async closeResources(
    acpClients: Array<[AcpBackendId, AcpClientEntry]>,
    quotaProbes: Array<Promise<AcpProviderStatus | undefined>>,
    subAgentFlushes: Array<Promise<void>> = [],
  ): Promise<void> {
    const resources = [
      ...acpClients.map(async ([backend, entry]) => {
        const dispose = this.disposeAcpClient(entry);
        const [, disposeResult] = await Promise.allSettled([
          entry.promise,
          dispose,
        ]);
        if (disposeResult.status === "rejected") {
          throw disposeResult.reason;
        }
        acpBackendAdapterLog.info("acp_client_closed", { backend });
      }),
      ...subAgentFlushes,
      ...(this.backgroundCapabilityProbe ? [this.backgroundCapabilityProbe] : []),
      ...[...this.ephemeralRuns].map(async (run) => {
        const [closed, drained] = await Promise.allSettled([
          this.closeEphemeralTransport(run), run.drained,
        ]);
        if (closed.status === "rejected") throw closed.reason;
        if (drained.status === "rejected") throw drained.reason;
        if (drained.value.error !== undefined) throw drained.value.error;
      }),
      ...quotaProbes,
    ];
    const cleanup = Promise.allSettled(resources).then((results) => {
      const errors: unknown[] = [];
      for (const [index, result] of results.entries()) {
        if (result.status === "rejected") {
          errors.push(result.reason);
          acpBackendAdapterLog.warn("acp_resource_close_failed", {
            resource:
              index < acpClients.length
                ? acpClients[index]?.[0]
                : index < resources.length - quotaProbes.length ? "ephemeral" : "antigravity-quota",
            error:
              result.reason instanceof Error
                ? result.reason.message
                : String(result.reason),
          });
        }
      }
      return errors;
    });
    let timer: NodeJS.Timeout | undefined;
    const errors = await Promise.race([
      cleanup,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), this.closeTimeoutMs);
      }),
    ]);
    if (timer) {
      clearTimeout(timer);
    }
    if (!errors) {
      acpBackendAdapterLog.warn("acp_close_timed_out", {
        clientCount: acpClients.length,
        timeoutMs: this.closeTimeoutMs,
      });
      throw new Error("ACP backend close timed out");
    }
    if (errors.length > 0) throw new AggregateError(errors, "ACP backend close failed");
  }

  private disposeAcpClient(entry: AcpClientEntry): Promise<void> {
    // A failed reap leaves the entry fenced until a later attempt confirms exit.
    entry.disposalStarted = true;
    entry.disposePromise ??= Promise.resolve().then(async () => {
      try {
        await entry.client.dispose();
      } finally {
        await this.endAcpSubAgentsForClient(entry.client, "cancelled");
      }
      const backend = this.ownedAcpClients.get(entry);
      this.ownedAcpClients.delete(entry);
      if (entry.poolKey && this.environmentFronts.get(entry.poolKey) === entry) {
        this.environmentFronts.delete(entry.poolKey);
      }
      if (backend) {
        for (const sessionId of entry.claimedSessions ?? []) {
          this.setMultiSlotSessionOwner(backend, sessionId);
        }
        for (const sessionId of entry.environmentSessions ?? []) {
          const route = this.environmentClients.get(JSON.stringify([backend, sessionId]));
          if (route?.entry === entry) route.entry = undefined;
        }
      }
      entry.environmentSessions?.clear();
      entry.claimedSessions?.clear();
    }).catch((error: unknown) => {
      entry.disposePromise = undefined;
      throw error;
    });
    return entry.disposePromise;
  }

  private retainAcpClient(
    backend: AcpBackendId,
    entry: AcpClientEntry,
  ): void {
    const retained = this.retainedAcpClients.get(backend) ?? new Set();
    retained.add(entry);
    this.retainedAcpClients.set(backend, retained);
  }

  usesManagedMcpGateway(backend: AppServerBackendKind, sessionId: string): boolean {
    return usesManagedAcpConnectionGateway(backend)
      && isAcpBackendId(backend)
      && isAgentToolAdvertisedLocally("search_mcp_tools")
      && isAgentToolAdvertisedLocally("call_mcp_tool")
      && this.findSessionOwner(backend, sessionId)?.client.usesManagedMcpGateway?.(sessionId) === true;
  }

  private findSessionOwner(
    backend: AcpBackendId,
    sessionId: string,
  ): AcpClientEntry | undefined {
    if (usesMultiSlotAccess(backend, this.options.runtimePolicy)) {
      const claimed = this.multiSlotSessionOwners.get(multiSlotOwnerKey(backend, sessionId));
      if (claimed) return claimed;
      const extraSlots: AcpClientSlot[] = backend === "acp:antigravity"
        ? [ANTIGRAVITY_FULL_ACCESS_SLOT]
        : backend === "acp:opencode"
          ? [OPENCODE_AUTO_ACCESS_SLOT, OPENCODE_FULL_ACCESS_SLOT]
          : [GROK_AUTO_ACCESS_SLOT, GROK_FULL_ACCESS_SLOT];
      for (const slot of extraSlots) {
        const entry = this.acpClients.get(slot);
        if (entry?.client.ownsSession?.(sessionId) === true) return entry;
      }
    }
    const environmentClient = this.environmentClients.get(JSON.stringify([backend, sessionId]));
    // A released environment process no longer owns the session; its next
    // request starts or joins one.
    if (environmentClient?.entry && !environmentClient.entry.disposalStarted) {
      return environmentClient.entry;
    }
    const current = this.acpClients.get(backend);
    if (current?.client.ownsSession?.(sessionId) === true) {
      return current;
    }
    return [...(this.retainedAcpClients.get(backend) ?? [])].find(
      (entry) => entry.client.ownsSession?.(sessionId) === true,
    );
  }

  private shouldEmitLiveToolNotification(
    backend: AcpBackendId,
    notification: AppServerNotification,
  ): boolean {
    const key = liveToolNotificationKey(backend, notification);
    const fingerprint = liveToolNotificationFingerprint(notification);
    if (!key || !fingerprint) {
      return true;
    }
    const previous = this.liveNotificationFingerprints.get(key);
    if (previous === fingerprint) {
      return false;
    }
    this.liveNotificationFingerprints.set(key, fingerprint);
    return true;
  }

  private shouldEmitLiveCompactedNotification(
    backend: AcpBackendId,
    notification: AppServerNotification,
  ): boolean {
    if (notification.method !== "thread/compacted") {
      return true;
    }
    const params = asPlainRecord(notification.params);
    const threadId = readNonEmptyString(params, "threadId");
    const itemId = readNonEmptyString(params, "itemId");
    if (!threadId || !itemId) {
      return true;
    }
    const key = `${backend}:${threadId}:${itemId}`;
    if (this.emittedCompactedItemKeys.has(key)) {
      return false;
    }
    if (this.emittedCompactedItemKeys.size >= 2_000) {
      const oldest = this.emittedCompactedItemKeys.values().next().value;
      if (oldest !== undefined) {
        this.emittedCompactedItemKeys.delete(oldest);
      }
    }
    this.emittedCompactedItemKeys.add(key);
    return true;
  }

  private clearLiveToolNotificationFingerprints(params: {
    backend: AcpBackendId;
    threadId: string;
    turnId: string;
  }): void {
    const prefix = `${params.backend}:${params.threadId}:${params.turnId}:`;
    for (const key of this.liveNotificationFingerprints.keys()) {
      if (key.startsWith(prefix)) {
        this.liveNotificationFingerprints.delete(key);
      }
    }
  }

  private async readLocalAgentsOnce(): Promise<{
    agents: AcpInstalledAgentRecord[];
    revision: number;
  }> {
    const revision = this.localAcpAgentsRevision;
    this.localAcpAgentsPromise ??= this.discoverLocalAcpAgents().catch((error) => {
      acpBackendAdapterLog.debug("local_acp_discovery_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    });
    return {
      agents: await this.localAcpAgentsPromise,
      revision,
    };
  }

  private async recordSessionStartRejection(agent: AcpInstalledAgentRecord, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    const restriction = acpDiscoveryActionRequiredMessage(agent.registryId, message);
    if (!restriction || this.closed || !this.acpAgentStore) return;
    const current = this.acpAgentStore.getInstalledAgent(agent.backendId);
    if (current?.installStatus !== "installed" || current.version !== agent.version
      || acpAgentLaunchIdentity(current) !== installedAgentLaunchIdentity(agent)
      || acpDiscoveryActionRequiredMessage(current.registryId, current.lastDiscoveryError) === restriction) {
      return;
    }
    this.acpAgentStore.upsertInstalledAgent({
      ...current,
      lastDiscoveryError: message,
      runtimeCapabilities: undefined,
      updatedAt: Math.max(Date.now(), current.updatedAt),
    });
    await this.emit({
      backend: agent.backendId,
      notification: {
        method: "backend/acpRuntimeCapabilities/updated",
        params: { backend: agent.backendId },
      },
    });
  }

  private quotaPool(backend: AcpBackendId, sessionId?: string, model?: string) {
    if (backend !== "acp:antigravity") return undefined;
    const selected = model ?? (sessionId && readAcpSelectedModel(this.getSession(backend, sessionId)?.acpRuntime));
    return antigravityModelPool(selected);
  }

  quotaHeldUntil(backend: AcpBackendId, sessionId?: string, model?: string): number | undefined {
    const account = this.options.resolveQuotaAccountKey?.(backend);
    const summary = this.quotaHolds.summary(backend, account);
    return summary.quotaHeldUntilByPool
      ? quotaDeadlineForPool(summary, this.quotaPool(backend, sessionId, model))
      : summary.quotaHeldUntil;
  }

  confirmAntigravitySignIn(): void {
    this.invalidateAntigravityQuota();
    this.planLimits.forget("acp:antigravity");
    this.quotaHolds.confirmAntigravitySignIn();
    this.publishQuotaHoldStatus("acp:antigravity");
  }

  refreshQuotaAccount(backend: AcpBackendId, previousAccount: string | undefined): void {
    const until = this.quotaHeldUntil(backend);
    const account = this.options.resolveQuotaAccountKey?.(backend);
    if (account === previousAccount) return;
    if (this.quotaHolds.until(backend, previousAccount) === until && (backend !== "acp:antigravity" || until === undefined)) return;
    if (until !== undefined) this.options.onQuotaHoldEntered?.(backend);
    this.publishQuotaHoldStatus(backend);
  }

  private publishQuotaHoldStatus(backend: AcpBackendId): void {
    void this.emit({
      backend,
      notification: { method: "backend/providerStatus/updated", params: { backend } },
    }).catch((error) => {
      acpBackendAdapterLog.warn("ACP quota hold status broadcast failed", { backend, error: String(error) });
    });
  }

  assertQuotaAvailable(backend: AcpBackendId, sessionId?: string, model?: string): void {
    const until = this.quotaHeldUntil(backend, sessionId, model);
    if (until !== undefined) throw new ThreadTurnQueueDispatchDeferred(until);
  }

  private captureQuotaObserver(backend: AcpBackendId, sessionId?: string, model?: string): AcpPromptQuotaObserver {
    const pool = this.quotaPool(backend, sessionId, model);
    const account = this.options.resolveQuotaAccountKey?.(backend);
    const signIn = this.quotaHolds.signIn(backend);
    return (signal) => {
      if (this.closed) return undefined;
      const delay = acpQuotaDelayMs(backend, signal);
      if (delay === undefined) return undefined;
      if ("text" in signal) {
        // Antigravity also streams ordinary model output here. Match an
        // already-observed depleted window in the current account, without
        // starting a usage probe from the prompt response.
        const reading = this.planLimits.snapshot(backend);
        const now = Date.now();
        if (!reading || reading.account !== account || reading.observedAt === undefined
          || now - reading.observedAt > 15 * 60_000) return undefined;
        const matching = reading.limits.filter((limit) => limit.usedPercent === 100
          && (!pool || antigravityLimitPool(limit) === pool)
          && limit.resetAt !== undefined && Math.abs(limit.resetAt - (now + delay)) <= 5_000);
        const reset = matching[0]?.resetAt;
        if (reset === undefined) return undefined;
        const pools = new Set(matching.map(antigravityLimitPool));
        const matchedPool = pool ?? (pools.size === 1 ? antigravityLimitPool(matching[0]!) : undefined);
        return this.quotaHolds.record(backend, account, Math.max(delay, reset - now), signIn, matchedPool);
      }
      return this.quotaHolds.record(backend, account, delay, signIn, pool);
    };
  }

  private createDefaultClient(agent: AcpInstalledAgentRecord, workspaceCwd?: string): AcpRuntimeClient {
    if (!agent.launchDescriptor) {
      throw new Error(`ACP backend ${agent.backendId} has no launch descriptor`);
    }
    if (!this.acpSessionStore?.upsertSession) {
      throw new Error("ACP session store is unavailable");
    }
    const baseLaunchIdentity = installedAgentLaunchIdentity(agent);
    const antigravity = agent.backendId === "acp:antigravity";
    const launchDescriptor = workspaceCwd ? {
      ...agent.launchDescriptor,
      antigravityWorkspaceScoped: true,
    } : agent.launchDescriptor;
    const grok = agent.backendId === "acp:grok";
    const opencodeOutpost = agent.backendId === "acp:opencode" && this.options.runtimePolicy !== undefined;
    const fullAccess = antigravity && agent.launchDescriptor.args.includes(ANTIGRAVITY_FULL_ACCESS_FLAG);
    const grokProcessMode = grok ? grokExecutionModeFromArgs(agent.launchDescriptor.args) : undefined;
    const opencodeProcessMode = opencodeOutpost
      ? (openCodeOutpostProcessModes.get(agent) ?? this.options.runtimePolicy?.executionModes[0] ?? "default")
      : undefined;
    const acpCapture = createProtocolCaptureFromEnv({
      backend: agent.backendId,
      backendInstance: grokProcessMode ?? opencodeProcessMode ?? (fullAccess ? "full-access" : "default"),
    });
    if (acpCapture) {
      this.captureStores.push(acpCapture.store);
    }
    const readPreference = this.readJobMonitorCreationPreference;
    const observeJobMonitorCatalog = !!readPreference && verifiedJobMonitorCatalogBuild(agent);
    // The rows this process starts with, as its launch identity counted them.
    const launchEnvRevision = this.options.providerEnvRevision?.(agent.backendId);
    const transport = this.createAcpTransport?.({ ...agent, launchDescriptor }) ?? new AcpStdioJsonRpcTransport({
      launchDescriptor,
      ...(this.resolveBaseEnv ? { resolveBaseEnv: this.resolveBaseEnv } : {}),
      ...this.providerEnvTransportOptions(agent.backendId, true),
      ...(agent.backendId === "acp:opencode" && this.options.resolveOpenCodeRuntimeConfig
        ? { resolveOpenCodeRuntimeConfig: () => this.recordOpenCodeRuntimeConfig(opencodeProcessMode) }
        : {}),
      ...(opencodeOutpost
        ? { enforceOpenCodeRuntimeConfig: true }
        : {}),
      ...(agent.backendId === "acp:opencode" && this.options.opencodeTokenMiserHook
        ? { opencodeTokenMiserHook: this.options.opencodeTokenMiserHook }
        : {}),
      ...(agent.backendId === "acp:opencode" && this.options.resolveOpenCodeSkillRoots
        ? { resolveOpenCodeSkillRoots: this.options.resolveOpenCodeSkillRoots }
        : {}),
      ...(antigravity && this.options.antigravityTokenMiserHook
        ? { antigravityTokenMiserHook: this.options.antigravityTokenMiserHook }
        : {}),
      observer: createCompositeJsonRpcObserver([
        acpCapture?.observer,
        createProtocolLogObserverFromEnv({ backend: agent.backendId }),
      ]),
    });
    // The verified ACP launcher starts the MCP command under its local
    // session worker. Other adapters and launch shapes keep their HTTP path.
    const preferOwnedMcp = antigravity && !workspaceCwd && agent.version === "1.5.18"
      && launchDescriptor.args.includes("--process-per-session") && !acpCapture;
    const client = new AcpAgentClient({
      backendId: agent.backendId,
      clientCapabilities: { clientInfo: readAcpClientInfo() },
      resolveTerminalBaseEnv: async () =>
        buildAcpChildProcessEnv(
          stripParentPwrAgentDevAndElectronEnv(
            (await this.resolveBaseEnv?.()) ?? await resolveHostSpawnEnv(),
          ),
          agent.launchDescriptor!.env,
        ),
      ...(antigravity ? {
        antigravityFullAccess: fullAccess,
        antigravityWorkspaceCwd: workspaceCwd,
        assertSessionOwner: (sessionId: string) => {
          const ownerKey = multiSlotOwnerKey("acp:antigravity", sessionId);
          const owner = this.multiSlotSessionOwners.get(ownerKey);
          if (this.closed || this.multiSlotTransfers.has(ownerKey) || (owner && owner.client !== client)) {
            throw new Error("The Antigravity session belongs to a different process. Try again.");
          }
        },
      } : {}),
      ...(grok ? {
        processExecutionMode: grokProcessMode,
        assertSessionOwner: (sessionId: string) => {
          const ownerKey = multiSlotOwnerKey("acp:grok", sessionId);
          const owner = this.multiSlotSessionOwners.get(ownerKey);
          if (this.closed || this.multiSlotTransfers.has(ownerKey) || (owner && owner.client !== client)) {
            throw new Error("The Grok session belongs to a different process. Try again.");
          }
        },
      } : {}),
      ...(opencodeOutpost ? {
        processExecutionMode: opencodeProcessMode,
        denyPermissions: this.options.runtimePolicy?.approvals === "never" && opencodeProcessMode !== "full-access",
        assertSessionOwner: (sessionId: string) => {
          const ownerKey = multiSlotOwnerKey("acp:opencode", sessionId);
          const owner = this.multiSlotSessionOwners.get(ownerKey);
          if (this.closed || this.multiSlotTransfers.has(ownerKey) || (owner && owner.client !== client)) {
            throw new Error("The OpenCode session belongs to a different process. Try again.");
          }
        },
      } : {}),
      ...(this.options.runtimePolicy ? {
        refusedWorkspaceRoots: [
          ...this.options.runtimePolicy.codexProtectedRoots,
          ...this.options.runtimePolicy.codexReadOnlyRoots,
        ],
      } : {}),
      agentDisplayName: agent.name,
      initialRuntimeCapabilities: acpRuntimeCapabilitiesForAgent(agent),
      onSessionStartError: (error) => this.recordSessionStartRejection(agent, error),
      onTurnStarted: ({ sessionId, turnId, native }) => {
        if (native) this.options.onFollowUpTurnStarted?.({ backend: agent.backendId, threadId: sessionId, turnId });
        this.notifyAcpSessionTurnStarted(agent.backendId, sessionId, turnId, client);
      },
      onAntigravitySchedules: (threadId, view, navigationChanged) => {
        if (view.summary) this.schedules.set(threadId, { client, view });
        else if (this.schedules.get(threadId)?.client === client) this.schedules.delete(threadId);
        else return;
        void this.emit({ backend: agent.backendId, notification: {
          method: "thread/sessionWakes/updated",
          params: { threadId, navigationChanged, ...(!view.summary ? { wakes: [] } : {}) },
        } }).catch((error: unknown) => acpBackendAdapterLog.warn("Could not publish Antigravity timers", { error: String(error) }));
      },
      onGrokWakePending: (sessionId, pending) => {
        if (pending) this.awaitedGrokWakes.set(sessionId, client);
        else if (this.awaitedGrokWakes.get(sessionId) === client) {
          this.awaitedGrokWakes.delete(sessionId);
          this.options.onGrokWakeReleased?.(sessionId);
        }
      },
      onNativeTurnStarted: async ({ sessionId, turnId, startedAt }) => {
        await this.emit({ backend: agent.backendId, notification: {
          method: "turn/started",
          params: { threadId: sessionId, turn: { id: turnId, status: "in_progress", startedAt } },
        } });
      },
      onElicitationComplete: ({ elicitationId, sessionId, requestId }) => {
        if (!sessionId) {
          return;
        }
        void this.emit({
          backend: agent.backendId,
          notification: {
            method: "mcpServer/elicitation/complete",
            params: {
              threadId: sessionId,
              elicitationId,
              ...(requestId ? { requestId } : {}),
            },
          },
        }).catch((error: unknown) => {
          acpBackendAdapterLog.warn("acp_elicitation_complete_emit_failed", {
            backend: agent.backendId,
            elicitationId,
            threadId: sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      },
      supportsTurnSteering: effectiveAcpAgentCapabilities(agent).steerTurn,
      assertQuotaAvailable: (sessionId) => this.assertQuotaAvailable(agent.backendId, sessionId),
      onUnknownModel: () => {
        if (this.closed) return;
        const current = this.getInstalledAgent(agent.backendId);
        if (current && current.version === agent.version && current.configDependencyFingerprint === agent.configDependencyFingerprint
          && current.launchDescriptor?.command === agent.launchDescriptor?.command) {
          this.requestAntigravityCatalogProbe(current, "unknown-model");
        }
      },
      observePromptQuota: (sessionId) => this.captureQuotaObserver(agent.backendId, sessionId),
      rolloutStore: this.acpRolloutStore,
      store: this.acpSessionStore as AcpSessionStorage,
      transport,
      onSessionUpdate: async ({
        vendorTaskActivity,
        assistantMessageItemId,
        completedAssistantMessage,
        completedReasoning,
        completedAcpCompactionRequest,
        contextUsageSource,
        fromSessionLoad,
        reasoningDelta,
        sessionId,
        replay,
        title,
        turnId,
        update,
      }) => {
        const updateKind = readAcpUpdateKind(update);
        const usageEnvelope = readAcpUsageEnvelope(update, agent.backendId);
        let liveUsageNotification: AppServerNotification | undefined;
        if (usageEnvelope && turnId && !fromSessionLoad) {
          const usageKey = [agent.backendId, sessionId, turnId].join(":");
          const previousUsage = this.liveTurnUsage.get(usageKey);
          const model =
            usageEnvelope.model ??
            previousUsage?.model ??
            selectedAcpModel(
              agent,
              this.getSession(agent.backendId, sessionId),
            );
          const tokenUsage = foldAcpTurnUsage(
            previousUsage?.tokenUsage,
            usageEnvelope,
          );
          this.liveTurnUsage.set(usageKey, { model, tokenUsage });
          // Publish each model call as it lands rather than banking the whole
          // turn until `turn_finished`. A long turn — a managed review runs
          // for minutes across a dozen calls — otherwise reports no usage at
          // all while it runs, which is what leaves the review sub-agent card
          // blank next to Codex's live one. Session-load replay is excluded:
          // those envelopes are history, not new spend.
          //
          // `totalTokenUsage` here is the running total for THIS TURN, since
          // `liveTurnUsage` is keyed by turn and dropped at `turn_finished`.
          // That is the ACP convention; Codex sends a session-cumulative total
          // in the same field. See the note on `AcpUsageEnvelope` before
          // changing this payload's shape.
          if (usageEnvelope.scope === "model-call") {
            liveUsageNotification = acpUsageNotification({
              envelope: {
                ...(model ? { model } : {}),
                scope: "model-call",
                tokenUsage: usageEnvelope.tokenUsage,
              },
              threadId: sessionId,
              totalTokenUsage: tokenUsage,
              turnId,
            });
          }
        }
        const promptSettledTurnFinished =
          updateKind === "turn_finished"
          && !fromSessionLoad
          && replay.threadStatus !== "active";
        if (!fromSessionLoad) {
          this.observeAcpSubAgentUpdate({
            backend: agent.backendId,
            sessionId,
            turnId,
            client,
            update,
            turnSettledOutcome: promptSettledTurnFinished
              ? (update.stopReason === "cancelled" ? "cancelled" : "completed")
              : undefined,
          });
        }
        if (promptSettledTurnFinished && turnId) {
          this.options.onTurnTerminalIngress?.({ backend: agent.backendId, threadId: sessionId, turnId });
        }
        const completedUsage =
          promptSettledTurnFinished && turnId
            ? this.liveTurnUsage.get(
                [agent.backendId, sessionId, turnId].join(":"),
              )
            : undefined;
        const usageNotification = completedUsage
          ? acpUsageNotification({
              envelope: {
                ...(completedUsage.model
                  ? { model: completedUsage.model }
                  : {}),
                scope: "turn",
                tokenUsage: completedUsage.tokenUsage,
              },
              threadId: sessionId,
              totalTokenUsage: completedUsage.tokenUsage,
              turnId,
            })
          : liveUsageNotification;
        const agentMessageDelta =
          updateKind === "agent_message_chunk"
            ? readAcpUpdateText(update)
            : undefined;
        const resolvedToolUpdate = fromSessionLoad
          ? undefined
          : this.liveToolUpdateResolver.resolve({
              backendId: agent.backendId,
              threadId: sessionId,
              turnId,
              update,
            });
        const buildToolNotifications = (toolUpdate: Record<string, unknown>) =>
          acpToolUpdateNotifications({
            backendId: agent.backendId,
            cwd: () => this.getSession(agent.backendId, sessionId)?.cwd,
            threadId: sessionId,
            turnId,
            update: toolUpdate,
          }).filter((notification) =>
            this.shouldEmitLiveToolNotification(agent.backendId, notification),
          );
        const toolNotifications = resolvedToolUpdate
          ? buildToolNotifications(resolvedToolUpdate)
          : [];
        const liveSessionUpdateNotifications = fromSessionLoad
          ? []
          : acpLiveUpdateNotifications({
              vendorTaskActivity,
              threadId: sessionId,
              turnId,
              update: this.liveToolUpdateResolver.resolveTerminalUpdate({
                backendId: agent.backendId,
                threadId: sessionId,
                turnId,
                update,
              }),
            }).filter((notification) =>
              notification.method === "item/started" || notification.method === "item/completed"
                ? this.shouldEmitLiveToolNotification(agent.backendId, notification)
                : notification.method === "thread/compacted"
                  ? this.shouldEmitLiveCompactedNotification(agent.backendId, notification)
                  : true,
            );
        const deferredTerminalToolNotifications =
          promptSettledTurnFinished && turnId
            ? this.liveToolUpdateResolver
                .drainDeferredTerminalUpdates({
                  backendId: agent.backendId,
                  threadId: sessionId,
                  turnId,
                })
                .flatMap(buildToolNotifications)
            : [];
        if (title) {
          await this.emit({
            backend: agent.backendId,
            notification: {
              method: "thread/name/updated",
              params: {
                threadId: sessionId,
                threadName: title,
                // The agent named its own session. `title` is only non-empty
                // when `updateSessionTitleFromAcpUpdate` accepted a topic
                // update, and that writes `derived` unconditionally, so this
                // is the source it just recorded rather than a guess.
                titleSource: "derived",
              },
            },
          });
        }
        if (updateKind === "available_commands_update") {
          const session = this.getSession(agent.backendId, sessionId);
          const cwd = agent.backendId === "acp:antigravity" && !session?.requiresAgentSessionRebind
            ? session?.antigravityPrimaryCwd ?? session?.cwd
            : undefined;
          await this.emit({
            backend: agent.backendId,
            notification: {
              method: "thread/availableCommands/updated",
              params: {
                threadId: sessionId,
                commands: session?.availableCommands ?? [],
                ...(session?.availableSkills ? { skills: session.availableSkills } : {}),
                ...(cwd ? { cwd: path.resolve(cwd) } : {}),
              },
            },
          });
        }
        // Session-load replay is history: a retry it repeats is long over.
        const modelRetryNotification =
          turnId && !fromSessionLoad
            ? this.modelRetryTracker.observe({
                backendId: agent.backendId,
                threadId: sessionId,
                turnId,
                update,
              })
            : undefined;
        if (modelRetryNotification) {
          await this.emit({
            backend: agent.backendId,
            notification: modelRetryNotification,
          });
        }
        const kimiYoloExecutionMode =
          agent.registryId === "kimi"
            ? readKimiYoloExecutionModeFromText(readAcpUpdateText(update) ?? "")
            : undefined;
        if (kimiYoloExecutionMode) {
          const metadata = this.getSession(agent.backendId, sessionId);
          if (
            metadata &&
            (metadata.executionMode ?? "default") !== kimiYoloExecutionMode
          ) {
            this.acpSessionStore?.upsertSession?.({
              ...metadata,
              executionMode: kimiYoloExecutionMode,
              updatedAt: fromSessionLoad
                ? metadata.updatedAt
                : Math.max(metadata.updatedAt, Date.now()),
            });
            await this.emit({
              backend: agent.backendId,
              notification: {
                method: "thread/executionMode/updated",
                params: {
                  threadId: sessionId,
                  executionMode: kimiYoloExecutionMode,
                },
              },
            });
          }
        }
        if (turnId && !fromSessionLoad && completedReasoning) {
          await this.emit({
            backend: agent.backendId,
            notification: {
              method: "item/completed",
              params: {
                threadId: sessionId,
                turnId,
                item: {
                  id: completedReasoning.id,
                  type: "reasoning",
                  summary: completedReasoning.summary,
                  content: completedReasoning.content,
                  ...(completedReasoning.durationMs !== undefined
                    ? { durationMs: completedReasoning.durationMs }
                    : {}),
                },
              },
            },
          });
        }
        if (turnId && !fromSessionLoad && completedAssistantMessage) {
          const completedImages = completedAssistantMessage.parts?.filter(
            (part): part is AppServerThreadImagePart => part.type === "image",
          ) ?? [];
          if (completedAssistantMessage.text.trim() || completedImages.length > 0) {
            const completedPhase = acpCompletedAssistantMessagePhase(
              completedAssistantMessage.phase,
              (promptSettledTurnFinished && update.stopReason !== "cancelled")
                || updateKind === "pwragent_steered_user_prompt"
                || isAcpResponseCompletedUpdateKind(updateKind)
                || updateKind === "agent_thought_chunk"
                || updateKind === "agent_message_chunk",
            );
            await this.emit({
              backend: agent.backendId,
              notification: {
                method: "item/completed",
                params: {
                  threadId: sessionId,
                  turnId,
                  item: {
                    id: completedAssistantMessage.id,
                    type: "agentMessage",
                    text: completedAssistantMessage.text,
                    ...(completedPhase ? { phase: completedPhase } : {}),
                    ...(completedImages.length > 0 ? { content: completedImages } : {}),
                  },
                },
              },
            });
          }
        }
        if (
          updateKind === "pwragent_steered_user_prompt"
          && turnId
          && !fromSessionLoad
        ) {
          await this.emit({
            backend: agent.backendId,
            notification: acpSteeredUserMessageNotification({
              threadId: sessionId,
              turnId,
              update,
            }),
          });
        }
        if (turnId && !fromSessionLoad && reasoningDelta) {
          if (reasoningDelta.reopened) {
            // Reopen the existing reasoning item in O(1) bytes so prior
            // content is preserved without resending the full history array on
            // every mid-response interleaved thought, then stream only the new
            // delta below.
            await this.emit({
              backend: agent.backendId,
              notification: {
                method: "item/started",
                params: {
                  threadId: sessionId,
                  turnId,
                  item: {
                    id: reasoningDelta.entry.id,
                    type: "reasoning",
                    summary: [],
                    content: [],
                  },
                },
              },
            });
          }
          if (reasoningDelta.delta) {
            await this.emit({
              backend: agent.backendId,
              notification: {
                method: "item/reasoning/textDelta",
                params: {
                  threadId: sessionId,
                  turnId,
                  itemId: reasoningDelta.itemId,
                  contentIndex: reasoningDelta.contentIndex,
                  delta: reasoningDelta.delta,
                },
              },
            });
          }
        }
        if (turnId && updateKind === "agent_message_chunk") {
          const delta = agentMessageDelta ?? readAcpUpdateText(update);
          // The client deliberately leaves the item ID unset when a provider
          // sends a whitespace-only chunk after a tool boundary. Do not revive
          // that skipped chunk under the legacy fallback ID: doing so creates
          // a blank live assistant card even though replay normalization drops
          // the same artifact. Preserve whitespace only when it continues an
          // already-active assistant item.
          if (delta && (assistantMessageItemId || delta.trim())) {
            await this.emit({
              backend: agent.backendId,
              notification: {
                method: "item/agentMessage/delta",
                params: {
                  threadId: sessionId,
                  turnId,
                  itemId:
                    assistantMessageItemId ?? `assistant:${turnId ?? sessionId}`,
                  delta,
                  phase: "final",
                },
              },
            });
          }
        }
        for (const notification of [
          ...toolNotifications,
          ...liveSessionUpdateNotifications,
          ...deferredTerminalToolNotifications,
        ]) {
          await this.emit({
            backend: agent.backendId,
            notification,
          });
        }
        if (usageNotification) {
          await this.emit({
            backend: agent.backendId,
            notification: usageNotification,
          });
        }
        const contextWindowNotification = this.liveContextWindowNotification({
          agent,
          sessionId,
          turnId,
          source: fromSessionLoad ? "session" : contextUsageSource,
          update,
        });
        if (contextWindowNotification) {
          await this.emit({
            backend: agent.backendId,
            notification: contextWindowNotification,
          });
        }
        if (promptSettledTurnFinished) {
          // The next turn reports again even if the count did not move, so a
          // window that missed this turn's update still catches up.
          this.liveContextWindows.delete(
            [agent.backendId, sessionId].join(":"),
          );
        }
        if (promptSettledTurnFinished && turnId) {
          this.liveTurnUsage.delete(
            [agent.backendId, sessionId, turnId].join(":"),
          );
          this.clearLiveToolNotificationFingerprints({
            backend: agent.backendId,
            threadId: sessionId,
            turnId,
          });
          this.liveToolUpdateResolver.clearTurn({
            backendId: agent.backendId,
            threadId: sessionId,
            turnId,
          });
          this.modelRetryTracker.clearTurn({
            backendId: agent.backendId,
            threadId: sessionId,
            turnId,
          });
          const completedFinalText =
            completedAssistantMessage?.phase === "final"
              ? completedAssistantMessage.text.trim()
              : "";
          const outputText = completedFinalText || readAcpUpdateText(update);
          // session/cancel settles the prompt with stopReason cancelled: the
          // turn stopped, it did not complete. An operator stop has already
          // emitted turn/cancelled as it sent the cancel, so this repeats it;
          // a quit sends the cancel alone and takes its end from this one.
          await this.emit({
            backend: agent.backendId,
            notification: update.stopReason === "cancelled"
              ? {
                  method: "turn/cancelled",
                  params: {
                    threadId: sessionId,
                    turnId,
                    turn: {
                      id: turnId,
                      status: "cancelled",
                      completedAt: Date.now(),
                    },
                  },
                }
              : {
                  method: "turn/completed",
                  params: {
                    threadId: sessionId,
                    turnId,
                    ...(completedAcpCompactionRequest ? { completedAcpCompactionRequest } : {}),
                    turn: {
                      id: turnId,
                      status: "completed",
                      completedAt: Date.now(),
                      output: outputText ? [{ type: "text", text: outputText }] : [],
                    },
                  },
                },
          });
        }
        // Replay status belongs to the snapshot captured when this update
        // arrived. Metadata and session-load callbacks can finish after a
        // newer prompt starts; publishing their old idle snapshot would retire
        // that running turn. Live lifecycle is owned by turn/started and the
        // prompt-settled terminal events, not transcript replay snapshots.
      },
      onPromptError: async ({ completedAssistantMessage, completedReasoning, sessionId, turnId, error, quotaHeldUntil, usage }) => {
        if (completedReasoning) {
          await this.emit({
            backend: agent.backendId,
            notification: {
              method: "item/completed",
              params: {
                threadId: sessionId,
                turnId,
                item: {
                  id: completedReasoning.id,
                  type: "reasoning",
                  summary: completedReasoning.summary,
                  content: completedReasoning.content,
                  ...(completedReasoning.durationMs !== undefined
                    ? { durationMs: completedReasoning.durationMs }
                    : {}),
                },
              },
            },
          }).catch(() => undefined);
        }
        if (completedAssistantMessage) {
          const completedImages = completedAssistantMessage.parts?.filter(
            (part): part is AppServerThreadImagePart => part.type === "image",
          ) ?? [];
          if (completedAssistantMessage.text.trim() || completedImages.length > 0) {
            const completedPhase = acpCompletedAssistantMessagePhase(
              completedAssistantMessage.phase,
              false,
            );
            await this.emit({
              backend: agent.backendId,
              notification: {
                method: "item/completed",
                params: {
                  threadId: sessionId,
                  turnId,
                  item: {
                    id: completedAssistantMessage.id,
                    type: "agentMessage",
                    text: completedAssistantMessage.text,
                    ...(completedPhase ? { phase: completedPhase } : {}),
                    ...(completedImages.length > 0 ? { content: completedImages } : {}),
                  },
                },
              },
            }).catch(() => undefined);
          }
        }
        this.options.onTurnTerminalIngress?.({ backend: agent.backendId, threadId: sessionId, turnId });
        this.settleAcpSessionSubAgents({
          backend: agent.backendId,
          sessionId,
          turnId,
          outcome: "failed",
        });
        const usageKey = [agent.backendId, sessionId, turnId].join(":");
        const wakeUsage = agent.backendId === "acp:grok" && isGrokWakePrompt(turnId)
          ? this.liveTurnUsage.get(usageKey) : undefined;
        const failedUsage = usage ?? (wakeUsage && { ...wakeUsage, scope: "turn" as const });
        this.liveTurnUsage.delete(usageKey);
        this.liveToolUpdateResolver.clearTurn({
          backendId: agent.backendId,
          threadId: sessionId,
          turnId,
        });
        this.modelRetryTracker.clearTurn({
          backendId: agent.backendId,
          threadId: sessionId,
          turnId,
        });
        if (failedUsage) {
          const notification = acpUsageNotification({
            envelope: failedUsage,
            model: selectedAcpModel(agent, this.getSession(agent.backendId, sessionId)),
            threadId: sessionId,
            totalTokenUsage: failedUsage.tokenUsage,
            turnId,
          });
          if (notification) {
            await this.emit({ backend: agent.backendId, notification }).catch((usageError: unknown) => {
              acpBackendAdapterLog.warn("acp_failed_prompt_usage_unreported", {
                backend: agent.backendId,
                turnId,
                error: usageError instanceof Error ? usageError.message : String(usageError),
              });
            });
          }
        }
        await this.emit({
          backend: agent.backendId,
          notification: {
            method: "turn/failed",
            params: {
              threadId: sessionId,
              turnId,
              turn: {
                id: turnId,
                status: "failed",
                completedAt: Date.now(),
                error: {
                  ...acpTurnError(error),
                  ...(quotaHeldUntil !== undefined ? { quotaHeldUntil } : {}),
                },
              },
            },
          },
        });
      },
      onMcpServerHealth: (threadId, health) => {
        void this.emit({ backend: agent.backendId, notification: {
          method: "mcpServer/startupStatus/updated", params: { threadId, ...health },
        } }).catch((error: unknown) => acpBackendAdapterLog.warn("Could not publish Grok MCP server status", { error: String(error) }));
      },
      onRuntimeCapabilities: async ({
        reportedModelMenu,
        fromSessionLoad,
        runtimeCapabilities,
        runtimeState,
        sessionId,
      }) => {
        // Workspace fronts repeat the same executable handshake. Publish
        // capability changes from sessions and discovery without writing the
        // installed-agent row for every physical front.
        if (workspaceCwd && !sessionId && runtimeCapabilities?.source === "initialize") return;
        const now = Date.now();
        const current = this.getInstalledAgent(agent.backendId) ?? agent;
        const grokBlocked =
          agent.registryId === "grok"
          && (
            current.installStatus !== "installed"
            || current.version !== agent.version
            || installedAcpRecordActionRequiredMessage(current) !== undefined
            || acpAgentLaunchIdentity(current) !== baseLaunchIdentity
            || (runtimeCapabilities.agentInfo?.version !== undefined
              && !isSupportedGrokCliVersion(runtimeCapabilities.agentInfo.version))
          );
        const cachedGrokPermissionModeOption =
          agent.registryId === "grok"
          && !hasGrokPermissionModeConfigOption(runtimeCapabilities)
          && !hasUnsupportedGrokModeCatalog(runtimeCapabilities)
          && (runtimeCapabilities.source === "initialize"
            || runtimeCapabilities.source === "models-update")
          && hasGrokPermissionModeConfigOption(current.runtimeCapabilities)
            ? findAcpPermissionModeConfigOption(current.runtimeCapabilities)
            : undefined;
        const effectiveRuntimeCapabilities = cachedGrokPermissionModeOption
          ? {
              ...runtimeCapabilities,
              configOptions: [
                ...(runtimeCapabilities.configOptions ?? []),
                cachedGrokPermissionModeOption,
              ],
            }
          : runtimeCapabilities;
        const grokUnsupportedModeCatalog =
          agent.registryId === "grok"
          && hasUnsupportedGrokModeCatalog(effectiveRuntimeCapabilities);
        // A turn still running on an old managed binary must not publish its
        // catalog over the newly selected installation. Its session state is
        // still authoritative for that thread.
        if (!grokBlocked
          && !grokUnsupportedModeCatalog
          && (agent.registryId !== "antigravity"
            || (current.version === agent.version
              && current.configDependencyFingerprint === agent.configDependencyFingerprint
              && current.launchDescriptor?.command === agent.launchDescriptor?.command
              && this.isRuntimeSelectionCurrent(current)))) {
          const updated = recordWithSessionRuntimeCapabilities(
            current, effectiveRuntimeCapabilities, now, reportedModelMenu, launchEnvRevision,
          );
          this.acpAgentStore?.upsertInstalledAgent(updated);
          if (agent.registryId === "antigravity" && sessionId && reportedModelMenu) {
            this.antigravityCatalogRevision++;
            this.requestAntigravityCatalogProbe(updated, "session");
          }
        }
        // Persist session runtime state before awaiting emit so callers of
        // ensureSession/resumeSession see settled store state and a late
        // continuation cannot clobber post-load updates or rollbacks.
        if (sessionId && runtimeState && this.acpSessionStore?.upsertSession) {
          const metadata = this.getSession(agent.backendId, sessionId);
          if (metadata) {
            this.acpSessionStore.upsertSession({
              ...metadata,
              acpRuntime: {
                ...metadata.acpRuntime,
                ...runtimeState,
                configValues: {
                  ...(metadata.acpRuntime?.configValues ?? {}),
                  ...(runtimeState.configValues ?? {}),
                },
              },
              updatedAt: fromSessionLoad
                ? metadata.updatedAt
                : Math.max(
                    metadata.updatedAt,
                    runtimeState.updatedAt ?? now,
                  ),
            });
          }
        }
        await this.emit({
          backend: agent.backendId,
          notification: {
            method: "backend/acpRuntimeCapabilities/updated",
            params: {
              backend: agent.backendId,
            },
          },
        });
      },
      onSessionRuntimeStateChange: async ({
        fromSessionLoad,
        sessionId,
        runtimeState,
      }) => {
        if (!this.acpSessionStore?.upsertSession) {
          return;
        }
        const metadata = this.getSession(agent.backendId, sessionId);
        if (!metadata) {
          return;
        }
        const acpRuntime = {
          ...metadata.acpRuntime,
          ...runtimeState,
          configValues: {
            ...(metadata.acpRuntime?.configValues ?? {}),
            ...(runtimeState.configValues ?? {}),
          },
        };
        this.acpSessionStore.upsertSession({
          ...metadata,
          acpRuntime,
          updatedAt: fromSessionLoad
            ? metadata.updatedAt
            : Math.max(
                metadata.updatedAt,
                runtimeState.updatedAt ?? Date.now(),
              ),
        });
        await this.emit({
          backend: agent.backendId,
          notification: {
            method: "thread/acpRuntime/updated",
            params: {
              threadId: sessionId,
              acpRuntime,
            },
          },
        });
      },
      onRequest: async (request, signal) => await this.handleServerRequest(agent.backendId, request, signal),
      // The agent tool server lists tools by this member's containment.
      agentToolCatalogKey: localMemberRole,
      ...(observeJobMonitorCatalog ? {
        readJobMonitorCreationPreference: async (sessionId) =>
          isAgentToolAdvertisedLocally("create_monitor_delegation")
          && (!sessionId || await readPreference(agent.backendId, sessionId)),
        onJobMonitorControlReady: async (threadId) => await this.emit({
          backend: agent.backendId,
          notification: { method: "thread/agent/updated", params: { threadId } },
        }),
      } : {}),
      mcpServers: async ({
        backendId,
        runtimeCapabilities,
        sessionId,
        managedReview,
        taskMonitor: startingTaskMonitor,
      }): Promise<AcpMcpServerRegistration> => {
        let baseRegistration: AcpMcpServerRegistration | undefined;
        const http = acpRuntimeSupportsHttpMcp(runtimeCapabilities);
        if (managedReview) {
          if (!http || !this.agentToolMcpServer || localMemberRole() === "contained") {
            return { servers: [] };
          }
          try {
            const registration = await this.agentToolMcpServer.registerClient({
              backend: backendId,
              threadId: sessionId,
              managedReview: true,
              ...(workspaceCwd ? { sessionRegistration: true } : {}),
            });
            const readTool = registration.readTool;
            return {
              servers: [registration.server],
              bindThread: registration.bindThread,
              releaseSessionRegistration: registration.releaseSessionRegistration,
              managedReviewLedgerAvailable: true,
              ...(readTool ? {
                hostApprovesToolCall: async (serverName: string, toolName: string) =>
                  serverName === registration.server.name
                  && pwragentToolSkipsAgentApproval(await readTool(toolName)),
              } : {}),
            };
          } catch (error) {
            acpBackendAdapterLog.warn("agent_tool_mcp_start_failed", {
              backend: backendId,
              error: error instanceof Error ? error.message : String(error),
              sessionId: sessionId ?? null,
            });
            return { servers: [] };
          }
        }
        const useManagedGateway = usesManagedAcpConnectionGateway(backendId) && this.managedMcpGatewayAvailable
          && isAgentToolAdvertisedLocally("search_mcp_tools") && isAgentToolAdvertisedLocally("call_mcp_tool");
        const taskMonitor = startingTaskMonitor || (sessionId && this.options.isTaskMonitorThread?.(backendId, sessionId));
        if (this.agentToolMcpServer) {
          try {
            const context = {
              backend: backendId,
              threadId: sessionId,
              ...(workspaceCwd ? { sessionRegistration: true } : {}),
              ...(taskMonitor ? { taskMonitor: true as const } : {}),
              ...(http && observeJobMonitorCatalog ? { observeJobMonitorCatalog: true } : {}),
            };
            const ownedProcess = http && preferOwnedMcp && transport instanceof AcpStdioJsonRpcTransport
              ? transport.readOwnedMcpProcess() : undefined;
            const native = ownedProcess
              ? await this.agentToolMcpServer.registerOwnedClient?.(context, ownedProcess) : undefined;
            const registration = native ?? await this.agentToolMcpServer.registerClient({
              ...context,
              ...(!http ? { stdioFallback: useManagedGateway ? "managed-connections" as const : true } : {}),
            });
            const readTool = registration.readTool;
            // ACP identifies stdio by the absence of a type. Passing the
            // internal discriminator makes its normalizer expect a URL.
            const { server } = registration;
            baseRegistration = {
              servers: [server.type === "stdio"
                ? { name: server.name, command: server.command, args: server.args, env: server.env }
                : http ? server : buildAgentToolStdioServer(server)],
              bindThread: registration.bindThread,
              releaseSessionRegistration: native?.revoke ?? registration.releaseSessionRegistration,
              readCapabilityOrientation: registration.readCapabilityOrientation,
              ...(readTool ? {
                hostApprovesToolCall: async (serverName: string, toolName: string, args?: unknown) => {
                  if (serverName !== registration.server.name) return false;
                  if (toolName === CALL_PWRAGENT_TOOL) {
                    const target = readPwrAgentCallTarget(args);
                    return target !== undefined && await readTool(CALL_PWRAGENT_TOOL) !== undefined
                      && pwragentToolSkipsAgentApproval(await readTool(target.name, "catalog"));
                  }
                  return pwragentToolSkipsAgentApproval(await readTool(toolName));
                },
              } : {}),
              ...(http && observeJobMonitorCatalog ? {
                readListedJobMonitorCreation: registration.readListedJobMonitorCreation,
              } : {}),
            };
          } catch (error) {
            acpBackendAdapterLog.warn("agent_tool_mcp_start_failed", {
              backend: backendId,
              error: error instanceof Error ? error.message : String(error),
              sessionId: sessionId ?? null,
            });
          }
        }
        // These runtimes can eagerly send large catalogs to the model.
        // The gateway reads selected connections live and enforces approval
        // for the specific tool and schema revision.
        if (baseRegistration && useManagedGateway) {
          return { ...baseRegistration, managedConnectionsViaGateway: true };
        }
        if (workspaceCwd) {
          baseRegistration?.releaseSessionRegistration?.();
          throw new Error("The Antigravity workspace process could not register its managed HTTP tools.");
        }
        try {
          const connections = await this.resolveMcpConnectionServers?.({ backendId, sessionId });
          return mergeMcpServerRegistrations(baseRegistration, connections);
        } catch (error) {
          baseRegistration?.releaseSessionRegistration?.();
          throw error;
        }
      },
    });
    return client;
  }

  private getOrCreateSubAgentSession(
    backend: AcpBackendId,
    sessionId: string,
    client?: AcpRuntimeClient,
  ) {
    const key = `${backend}:${sessionId}`;
    let state = this.subAgentSessions.get(key);
    if (!state) {
      state = {
        backend,
        sessionId,
        tracker: new AcpSubAgentTracker(),
        recordedKeys: new Map(),
        publishedActivities: new Map(),
        publishedActivityRevision: 0,
        flushChain: Promise.resolve(),
        consecutiveFlushFailures: 0,
      };
      this.subAgentSessions.set(key, state);
    }
    if (client && state.client !== client) {
      this.unlinkSubAgentSession(key, state.client);
      state.client = client;
      const keys = this.subAgentSessionKeysByClient.get(client) ?? new Set<string>();
      keys.add(key);
      this.subAgentSessionKeysByClient.set(client, keys);
    }
    return state;
  }

  private unlinkSubAgentSession(key: string, client?: AcpRuntimeClient): void {
    if (!client) return;
    const keys = this.subAgentSessionKeysByClient.get(client);
    if (keys?.delete(key) && keys.size === 0) this.subAgentSessionKeysByClient.delete(client);
  }

  private deleteSubAgentSession(key: string): void {
    this.unlinkSubAgentSession(key, this.subAgentSessions.get(key)?.client);
    this.subAgentSessions.delete(key);
  }

  private notifyAcpSessionTurnStarted(
    backend: AcpBackendId,
    sessionId: string,
    turnId: string,
    client?: AcpRuntimeClient,
  ): void {
    if (!this.options.recordSubAgents) {
      return;
    }
    if (!this.subAgentSessions.has(`${backend}:${sessionId}`)) return;
    const state = this.getOrCreateSubAgentSession(backend, sessionId, client);
    const dirty = state.lastTurnId !== turnId ? state.tracker.onTurnStarted(turnId) : false;
    state.lastTurnId = turnId;
    if (dirty) {
      this.scheduleAcpSessionSubAgentFlush(state);
    }
    this.publishAcpSubAgentActivity(state);
  }

  private observeAcpSubAgentUpdate(params: {
    backend: AcpBackendId;
    sessionId: string;
    turnId?: string;
    client?: AcpRuntimeClient;
    update: Record<string, unknown>;
    turnSettledOutcome?: "completed" | "cancelled";
  }): void {
    if (!this.options.recordSubAgents) {
      return;
    }
    const key = `${params.backend}:${params.sessionId}`;
    const existing = this.subAgentSessions.get(key);
    const kind = readAcpUpdateKind(params.update);
    const isRelevantUpdate =
      kind === "subagent_spawned"
      || kind === "subagent_progress"
      || kind === "subagent_finished"
      || kind === "tool_call"
      || kind === "tool_call_update";
    if (!existing && (!isRelevantUpdate || !isAcpSubAgentRelevantUpdate(params.update))) {
      return;
    }
    const state = this.getOrCreateSubAgentSession(params.backend, params.sessionId, params.client);
    let dirty = false;
    if (params.turnId && state.lastTurnId && state.lastTurnId !== params.turnId) {
      dirty = state.tracker.onTurnStarted(params.turnId) || dirty;
    }
    if (params.turnId) {
      state.lastTurnId = params.turnId;
    }
    if (isRelevantUpdate) {
      dirty = state.tracker.apply({
        backendId: params.backend,
        turnId: params.turnId,
        update: params.update,
      }) || dirty;
    }
    if (params.turnSettledOutcome) {
      dirty = state.tracker.settleTurn({
        turnId: params.turnId,
        outcome: params.turnSettledOutcome,
      }) || dirty;
    }
    // A worker's own tool call names what it is doing; that line is live
    // only and never dirties a card.
    if (kind === "tool_call") state.tracker.observeStep(params.update);
    this.publishAcpSubAgentActivity(state);
    if (!dirty && !(params.turnSettledOutcome && state.flushTimer !== undefined)) {
      return;
    }
    if (params.turnSettledOutcome) {
      // Terminal turn settlement flushes immediately so callers observing
      // turn completion see settled cards without waiting for another tick.
      this.drainAcpSessionSubAgentFlush(state);
    } else {
      this.scheduleAcpSessionSubAgentFlush(state);
    }
  }

  private settleAcpSessionSubAgents(params: {
    backend: AcpBackendId;
    sessionId: string;
    turnId?: string;
    outcome: "completed" | "failed" | "cancelled";
  }): void {
    if (!this.options.recordSubAgents) {
      return;
    }
    const state = this.subAgentSessions.get(`${params.backend}:${params.sessionId}`);
    if (!state) {
      return;
    }
    const settled = state.tracker.settleTurn({ turnId: params.turnId, outcome: params.outcome });
    this.publishAcpSubAgentActivity(state);
    if (!settled && state.flushTimer === undefined) {
      return;
    }
    this.drainAcpSessionSubAgentFlush(state);
  }

  /**
   * Publishes the sub-agent step lines that changed. Only an event: a line is
   * command text that changes with every tool call, so it is never recorded.
   */
  private publishAcpSubAgentActivity(state: {
    backend: AcpBackendId;
    sessionId: string;
    tracker: AcpSubAgentTracker;
    publishedActivities: ReadonlyMap<string, string>;
    publishedActivityRevision: number;
  }): void {
    // Every session update passes through here, streamed text included;
    // only a step line that started, changed or ended costs any work.
    if (state.tracker.activityRevision === state.publishedActivityRevision) return;
    state.publishedActivityRevision = state.tracker.activityRevision;
    const current = state.tracker.subAgentActivities();
    const changes = subAgentActivityChanges(state.publishedActivities, current);
    if (!changes) return;
    state.publishedActivities = new Map(current.map((line) => [line.monitorId, line.activity]));
    void this.emit({ backend: state.backend, notification: { method: "thread/subAgentActivity/updated",
      params: { threadId: state.sessionId, ...changes } } }).catch((error: unknown) => {
      acpBackendAdapterLog.warn("acp_subagent_activity_emit_failed", {
        backendId: state.backend, sessionId: state.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private async endAcpSubAgentsForClient(
    client: AcpRuntimeClient,
    status: "cancelled" | "failure",
  ): Promise<void> {
    const flushes: Array<Promise<void>> = [];
    for (const key of this.subAgentSessionKeysByClient.get(client) ?? []) {
      const state = this.subAgentSessions.get(key)!;
      if (state.tracker.endRunningSubAgents(status) || state.flushTimer !== undefined) {
        this.drainAcpSessionSubAgentFlush(state);
      }
      this.publishAcpSubAgentActivity(state);
      flushes.push(state.flushChain);
      this.deleteSubAgentSession(key);
    }
    if (flushes.length > 0) {
      await Promise.allSettled(flushes);
    }
  }

  private endAllAcpSubAgents(status: "cancelled" | "failure"): Array<Promise<void>> {
    const flushes: Array<Promise<void>> = [];
    for (const [key, state] of [...this.subAgentSessions]) {
      if (state.tracker.endRunningSubAgents(status) || state.flushTimer !== undefined) {
        this.drainAcpSessionSubAgentFlush(state);
      }
      this.publishAcpSubAgentActivity(state);
      flushes.push(state.flushChain);
      this.deleteSubAgentSession(key);
    }
    return flushes;
  }

  private scheduleAcpSessionSubAgentFlush(
    state: {
      backend: AcpBackendId;
      sessionId: string;
      tracker: AcpSubAgentTracker;
      recordedKeys: Map<string, string>;
      flushTimer?: ReturnType<typeof setTimeout>;
      flushChain: Promise<void>;
      consecutiveFlushFailures: number;
    },
    delayMs = 25,
  ): void {
    if (!this.options.recordSubAgents || state.flushTimer !== undefined) {
      return;
    }
    // Coalesce parallel sub-agent launches arriving within one 25ms burst into
    // a single SQLite transaction instead of one commit per tool_call update.
    // Terminal turn settlement, prompt errors, client disposal, and close drain
    // immediately without waiting for the timer.
    state.flushTimer = setTimeout(() => {
      state.flushTimer = undefined;
      this.drainAcpSessionSubAgentFlush(state);
    }, delayMs);
    state.flushTimer.unref?.();
  }

  private drainAcpSessionSubAgentFlush(state: {
    backend: AcpBackendId;
    sessionId: string;
    tracker: AcpSubAgentTracker;
    recordedKeys: Map<string, string>;
    flushTimer?: ReturnType<typeof setTimeout>;
    flushChain: Promise<void>;
    consecutiveFlushFailures: number;
  }): void {
    if (state.flushTimer !== undefined) {
      clearTimeout(state.flushTimer);
      state.flushTimer = undefined;
    }
    const recordSubAgents = this.options.recordSubAgents;
    if (!recordSubAgents) {
      return;
    }
    const { backend, sessionId } = state;
    const changed = state.tracker.takeDirtySubAgentCards().flatMap((card) => {
      const fingerprint = JSON.stringify(card);
      return state.recordedKeys.get(card.monitorId) === fingerprint
        ? []
        : [{ card, fingerprint }];
    });
    if (changed.length === 0) {
      return;
    }
    // Optimistically stamp fingerprints before enqueueing so rapid back-to-back
    // updates only emit deltas, and restore them if persistence fails so a later
    // update or bounded retry can persist them.
    const previousFingerprints = changed.map(({ card, fingerprint }) => ({
      monitorId: card.monitorId,
      subAgentId: card.subAgentId,
      fingerprint,
      previous: state.recordedKeys.get(card.monitorId),
    }));
    for (const { card, fingerprint } of changed) {
      state.recordedKeys.set(card.monitorId, fingerprint);
    }
    const subAgents = changed.map(({ card }) => card);
    state.flushChain = state.flushChain.then(async () => {
      try {
        await recordSubAgents({
          backend,
          threadId: sessionId,
          subAgents,
        });
        state.consecutiveFlushFailures = 0;
      } catch (error) {
        const retryIds: string[] = [];
        for (const { monitorId, subAgentId, fingerprint, previous } of previousFingerprints) {
          if (state.recordedKeys.get(monitorId) !== fingerprint) {
            continue;
          }
          if (previous === undefined) {
            state.recordedKeys.delete(monitorId);
          } else {
            state.recordedKeys.set(monitorId, previous);
          }
          retryIds.push(subAgentId);
        }
        if (retryIds.length > 0) {
          state.tracker.markDirty(retryIds);
          state.consecutiveFlushFailures += 1;
          const sessionKey = `${backend}:${sessionId}`;
          if (
            !this.closed
            && this.subAgentSessions.get(sessionKey) === state
            && state.consecutiveFlushFailures <= 2
          ) {
            this.scheduleAcpSessionSubAgentFlush(
              state,
              state.consecutiveFlushFailures === 1 ? 100 : 400,
            );
          }
        }
        acpBackendAdapterLog.warn("acp_subagents_record_failed", {
          backend,
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }
}
