import { usesManagedAcpConnectionGateway } from "../acp/acp-agent-capabilities";
import { CompactTurnSteerDeferred } from "@pwragent/owner-core/thread-steer-submission-lifecycle";
import { GrokTurnTargetChanged } from "../acp/grok-native-turn";
import { probeLocalModelContextWindow } from "../acp/local-model-server-probe";
import {
  buildOpenCodeCatalogSummary,
  buildOpenCodeProviderConfig,
  classifyOpenCodeVaultProviderEndpoints,
  classifyOpenCodeVaultRecords,
  probeLocalContextWindows,
  probeLocalVaultContextWindows,
  resolveOpenCodeStandaloneVaultTarget,
  type OpenCodeOutpostPolicyInput,
  type OpenCodeRuntimeConfig,
  type OpenCodeVaultProviderInput,
} from "../acp/opencode-provider-config";
import {
  ProviderConcurrencyScheduler,
  type ProviderConcurrencyWaitEntry,
} from "@pwragent/owner-core/provider-concurrency-scheduler";
import { parseThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { parseActiveTurnKey } from "./thread-turn-keys";
import { setProviderConcurrencyStatusResolver } from "../settings/provider-automation-policy-service";
import { ThreadModelSettings } from "./thread-model-settings";
import { AcpSessionRuntimeOptions } from "./acp-session-runtime-options";
import { getTurnRoutingStorage } from "../storage/turn-routing-storage";
import { buildLaunchpadOptions } from "./thread-model-options";
import { resolveRoutedKey, TurnRoutingService } from "../turn-routing";
import { HeadlessAutomationTurns } from "./headless-automation-turns";
import { TurnEventObservers, type TurnEventObserver } from "./turn-event-observer";
import { CodexRuntimeSupervisor } from "./codex-runtime-supervisor";
import { RegistryTurnState } from "./registry-turn-state";
import { ThreadMaintenanceToolScans } from "../agent-tools/thread-maintenance-tool-scans";
import type { RegistryContext } from "./registry-context";
import { getMainLogger } from "../log";
import { applicationHost as app, getOptionalOwnerHostServices, getOwnerHostServices } from "../owner-host";
import { buildPwrAgentToolGuideDefinition } from "../agent-tools/pwragent-tool-guide";
import { agentToolPermissionDeniedMessage } from "../agent-tools/app-management-authorization";
import { ScriptToolError } from "@pwragent/shared/script-tools";
import { buildPwrAgentTaskMonitorToolDefinitions } from "../agent-tools/pwragent-task-monitor-agent-tools";
import { buildManagedReviewLedgerToolRouter } from "../agent-tools/pwragent-managed-review-ledger-tools";
import { ManagedReviewCandidateLedger } from "./managed-review-candidate-ledger";
import { ClaudeBackend } from "../claude/claude-backend";
import { inspectClaudeInstallation } from "../claude/claude-executable";
import { resolveMainEntryPath } from "../runtime-resources";
import { openClaudeSessionReader } from "../claude/claude-session-reader";
import { PlanLimitStore } from "./plan-limit-store";
import { usageAccountKey } from "../usage-account-identity";
import { DEFAULT_CHECKOUT_HIBERNATION_POLICY } from "@pwragent/shared/checkout-hibernation-policy";
import { DEFAULT_THREAD_ARCHIVE_POLICY } from "@pwragent/shared/thread-archive-policy";
import { restartGateHolds } from "./restart-continuation-gate";
import { wrapCodexProviderUsageAttribution } from "./codex-provider-usage-attribution";
import { CodexModelProviderCatalog } from "./codex-model-provider-catalog";
import { CodexProviderCatalogRetry } from "./codex-provider-catalog-retry";
import { createProviderRuntimeClient } from "../codex-app-server/provider-runtime-client";
import { createCodexAppServerGenerationPool } from "../codex-app-server/app-server-generation-pool";
import { bonsaiNativeMcpOverrides } from "../codex-app-server/bonsai-runtime";
import { createProviderRuntimeResourceController } from "../codex-app-server/portable-provider-runtime";
import { verifyPortableProvider } from "../codex-app-server/portable-provider-probe";
import {
  acpModelMayRunOnLocalProvider,
  codexModelProviderApiKeyEnv,
  filterProvidersForHarness,
  providerRunsOnHarness,
  type CodexModelProviderSettings,
} from "@pwragent/shared/codex-model-providers";
import type { CodexProviderGatewayRequest } from "@pwragent/shared/codex-provider-gateway";
import type { CodexModelProviderCatalogState } from "@pwragent/shared/contracts/backend";
import { ThreadCorrespondenceStore } from "./thread-correspondence-store";
import { PendingEnvironmentLaunchStore } from "./pending-environment-launch-store";
import { randomBytes, randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import path from "node:path";
import {
  findLiveProfileRuntimeMarkers,
  getProcessRuntimeIdentity,
  resolveActiveProfileName,
  resolveActiveProfilePath,
} from "../profile";
import {
  createAcpAvailableCommandsStorage,
  createAcpQuotaHoldStorage,
  createArchiveCleanupCheckpointStorage,
  createProjectHeldWakeupStorage,
  createProviderThreadSnapshotStorage,
  createRetainedOwnerThreadStorage,
  createRestartContinuationStorage,
  createTaskMonitorWakeStorage,
  createTokenMiserStorage,
} from "../storage/desktop-runtime-storage";
import { getAppStateMode, isAppStateInitialized } from "../storage/desktop-runtime-storage";
import { getMcpConnectionGatewayService } from "../mcp-connections/mcp-connection-gateway-service";
import { buildThreadIdentityKey, isAcpBackendId } from "@pwragent/shared/contracts/navigation";
import type { AcpBackendId, AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  DEFAULT_PR_AUTO_DISPATCH_ENABLED_FOR_NEW_THREADS,
  DESKTOP_SPEND_ALERT_POLICY_DEFAULT,
  DESKTOP_TOOL_OUTPUT_ALERT_POLICY_DEFAULT,
} from "@pwragent/shared/contracts/settings";
import { AcpBackendAdapter, createLocalAcpAgentDiscovery, noLocalAcpAgentDiscovery } from "./acp-backend-adapter";
import { CodexAppServerClient } from "../codex-app-server/desktop-client";
import { DEFAULT_CODEX_APP_SERVER_RECYCLE_SETTINGS } from "../codex-app-server/app-server-recycle-policy";
import { buildPwrAgentMessagingPdfToolRouter } from "../agent-tools/pwragent-messaging-agent-tools";
import { resolveAgentToolCatalogs, resolveParentMcpLookup } from "../agent-tools/agent-tool-catalog-registry";
import { AgentToolRouter } from "../agent-tools/agent-tool-router";
import { buildMcpGatewayToolDefinitions } from "../agent-tools/pwragent-mcp-gateway-tools";
import { McpGatewayToolService } from "../mcp-connections/mcp-gateway-tool-service";
import { READ_MCP_CONTEXT } from "../mcp-connections/mcp-gateway-context";
import { AutomaticCommandTokenMiser } from "../token-miser/automatic-command-reducer";
import {
  buildCodexPreToolUseRewriteOutput,
  getTokenMiserBridgeDescriptorPath,
  parseCodexPostToolUsePayload,
  parseCodexPreToolUsePayload,
  parseOpenCodePostToolUsePayload,
  parseOpenCodePreToolUsePayload,
  TokenMiserHookBridge,
} from "../token-miser/token-miser-hook-bridge";
import {
  CODEX_TOKEN_MISER_INTERPRETER_ENV,
  codexTokenMiserHookLaunchArgs,
  legacyCodexTokenMiserDisableArgs,
  listLegacyCodexTokenMiserPlugins,
} from "../token-miser/token-miser-codex-hooks";
import {
  serializeToolResponse,
  TOKEN_MISER_DIAGNOSTICS_DIRNAME,
} from "../token-miser/token-miser-types";
import { TokenMiserDiagnostics } from "../token-miser/token-miser-diagnostics";
import { generateAcpStructuredObject } from "./acp-structured-generation";
import { boundedCommandHelper, BOUNDED_HELPER_TIMEOUT_MS } from "../token-miser/bounded-command-helper";
import {
  flushPendingOpenAIDecisionsUsage,
  hasOpenAIDecisionsUsageRuntime,
  recordOpenAIDecisionsAttemptsUsage,
} from "../openai-decisions/openai-decisions-runtime";
import {
  enqueueOpenAIDecisionsAttemptsUsage,
  type OpenAIDecisionsUsageRecorder,
} from "../openai-decisions/openai-decisions-service";
import { OpenAIDecisionsUsageBatcher } from "../openai-decisions/openai-decisions-usage-batcher";
import { TokenMiserService } from "../token-miser/token-miser-service";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";
import { createScratchProjectDirectory as defaultCreateScratchProjectDirectory } from "./scratch-projects";
import { CodexProtocolCaptureSession } from "../diagnostics/codex-protocol-capture";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { createProtocolCaptureFromEnv } from "../testing/protocol-capture";
import type { ProtocolCaptureStore } from "../testing/capture-store";
import { GitDirectoryService } from "./git-directory-service";
import { GitWorkingStateService } from "./git-working-state-service";
import { resolveWorktreeRepositoryDirectory } from "./thread-directory-enricher";
import { GitWorkspaceHandoffService } from "./git-workspace-handoff-service";
import { WorktreeArchiveService } from "./worktree-archive-service";
import { ArchiveDependencyTrash } from "./archive-dependency-trash";
import { WorktreeRecoveryService } from "./worktree-recovery-service";
import { userHomeWorktreesRoot } from "../settings/desktop-config";
import { WORKTREE_FOLDER_MARKER } from "../settings/worktree-folder-check";
import { WorktreeContainerService } from "./worktree-container-service";
import { createCompositeJsonRpcObserver, createProtocolLogObserverFromEnv } from "./protocol-log-observer";
import {
  ThreadTitleGenerationService,
  type ThreadTitleGenerator,
} from "@pwragent/owner-core/thread-title-generation-service";
import { AcpThreadTitleGenerator } from "./acp-thread-title-generator";
import { ensureAcpHelperWorkspace } from "../acp/acp-capability-probe";
import { getDesktopConfigStore, getDesktopSettingsService } from "../settings/desktop-settings-singleton";
import { resolveHostSpawnEnv } from "../host-spawn-env";
import { resolveSpendAlertPolicy, resolveToolOutputAlertPolicy } from "../settings/config-store/config-domains";
import {
  acpProviderEnabledFromSnapshot,
  providerProjectionForRegistryId,
} from "../settings/config-store/provider-runtime-config";
import { ONBOARDING_CODEX_GATE_ENABLED } from "../settings/desktop-settings-service";
import { BackendModelCatalog } from "./backend-model-catalog";
import { ThreadTurnQueue } from "@pwragent/owner-core/thread-turn-queue";
import { QueuedMessageTitler } from "./queued-message-title";
import {
  ACP_AVAILABLE_COMMAND_PROBE_BUDGET_MS,
  ACP_SESSION_IDLE_CLOSE_MS,
  CODEX_THREAD_IDLE_UNSUBSCRIBE_MS,
  RUNNING_TURN_SHUTDOWN_STOP_TIMEOUT_MS,
  createReplayClientsFromEnv,
  readProviderRuntimeFingerprints,
} from "./backend-registry-runtime-helpers";
import { buildPendingRequestKey } from "./thread-turn-keys";
import { GROK_TITLE_HELPER_SESSION_POLICY, createReplayThreadTitleService } from "./thread-transcript-helpers";
import { buildCodexClientArgs, withTokenMiserBridgeDescriptorEnv } from "./codex-thread-config";
import { createDefaultCodexEnvironmentHydrationStore } from "./thread-launchpad-helpers";
import { DesktopBackendRegistry } from "./backend-registry";
import { ForgeToolBridge } from "./forge-tool-bridge";
import { ThreadInspectionTools } from "./thread-inspection-tools";
import { ThreadMcpConnections } from "./thread-mcp-connections";
import { ManagedReviewService } from "./managed-review-service";
import { SubAgentMonitorService } from "./subagent-monitor-service";
import { ThreadUsageLedger } from "./thread-usage-ledger";
import { ThreadArchiveCoordinator, type ThreadArchiveCoordinatorDependencies } from "./thread-archive-coordinator";
import { ThreadWorkspaceService } from "./thread-workspace-service";
import { ThreadDirectoryService, type ThreadDirectoryServiceDependencies } from "./thread-directory-service";
import type { DesktopBackendRegistryOptions, RegistryDependencies } from "./backend-registry-construction";
import { materializeBundledSkillSet } from "../agent-tools/bundled-skill-root";
import { isAgentToolAdvertisedLocally, localAgentToolRefusal } from "../member-containment";

// How often the ACP skill listing rewrites its skill set and marks it in use.
const LISTED_SKILL_SET_REFRESH_MS = 60 * 60 * 1000;

// A Codex thread keeps the PDF server it started with after this member
// becomes contained, so the server refuses each call outside the allowlist.
function refuseUnlistedPdfTool(params: { tool: string }): string | undefined {
  return localAgentToolRefusal(params.tool);
}

const backendRegistryLog = getMainLogger("pwragent:backend-registry");

/** The domain modules the composition root built for one registry. */
export interface RegistryModules {
  readonly planLimits: PlanLimitStore;
  readonly turnState: RegistryTurnState;
  readonly turnEventObservers: TurnEventObservers;
  readonly forgeToolBridge: ForgeToolBridge;
  readonly threadInspectionTools: ThreadInspectionTools;
  readonly threadMcpConnections: ThreadMcpConnections;
  readonly headlessAutomation: HeadlessAutomationTurns;
  readonly acpSessionRuntimeOptions: AcpSessionRuntimeOptions;
  readonly threadModelSettings: ThreadModelSettings;
  readonly managedReviewService: ManagedReviewService;
  readonly subAgentMonitorService: SubAgentMonitorService;
  readonly threadUsageLedger: ThreadUsageLedger;
  readonly threadArchiveCoordinator: ThreadArchiveCoordinator;
  readonly threadWorkspaceService: ThreadWorkspaceService;
  readonly threadDirectoryService: ThreadDirectoryService;
  readonly codexRuntimeSupervisor: CodexRuntimeSupervisor;
}

const registryModulesByRegistry = new WeakMap<DesktopBackendRegistry, RegistryModules>();

/**
 * Tests reach an extracted module's public interface here instead of casting
 * into the registry. Production code calls the registry's facade members;
 * backend-registry-wiring.property.test.ts holds that rule.
 */
/**
 * Steer rejections that mean the target turn ended, changed, is compacting, or
 * cannot take another mid-turn steer right now. The provider did not accept the
 * message, so the turn queue keeps the entry queued to run on the next opening
 * instead of placing the thread in `Held` state.
 */
export function isRetryableQueuedSteerError(error: unknown): boolean {
  if (error instanceof GrokTurnTargetChanged || error instanceof CompactTurnSteerDeferred) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /no active turn|expected active turn id/i.test(message)
    || /\bturn (?:finished|was cancelled) before steering was accepted\b/i.test(message)
    || /running prompt is being cancelled/i.test(message)
    || /another antigravity steering request is already in flight/i.test(message)
    || /too many pending steer messages/i.test(message)
    || /is compacting and cannot accept steering/i.test(message);
}

export function registryModules(registry: DesktopBackendRegistry): RegistryModules {
  const modules = registryModulesByRegistry.get(registry);
  if (!modules) throw new Error("This registry was not built by createDesktopBackendRegistry.");
  return modules;
}

/** Owner-only composition. Provider callbacks bind after all collaborators exist. */
export function createDesktopBackendRegistry(options?: DesktopBackendRegistryOptions): DesktopBackendRegistry {
  let ports: ReturnType<DesktopBackendRegistry["constructionPorts"]>;
  const initialize: Array<() => void> = [];
  const planLimits = new PlanLimitStore();
  const captureStores: ProtocolCaptureStore[] = [];
  let ownerAdmission: RegistryDependencies["ownerAdmission"];
  let configStore: RegistryDependencies["configStore"];
  let archiveCleanupCheckpointStore: ThreadArchiveCoordinatorDependencies["archiveCleanupCheckpointStore"];
  let projectHeldWakeupStore: RegistryDependencies["projectHeldWakeupStore"];
  let restartContinuationStore: RegistryDependencies["restartContinuationStore"];
  let mcpConnectionService: RegistryDependencies["mcpConnectionService"];
  let providerThreadSnapshotStore: RegistryDependencies["providerThreadSnapshotStore"];
  let retainedOwnerThreadStorage: RegistryDependencies["retainedOwnerThreadStorage"];
  let codexProtocolCaptureSession: RegistryDependencies["codexProtocolCaptureSession"];
  let resolveCodexRuntimeCommandFn: RegistryDependencies["resolveCodexRuntimeCommandFn"];
  let resolveTokenMiserCodexRuntimeFn: RegistryDependencies["resolveTokenMiserCodexRuntimeFn"];
  let codexEnvironmentCommandEnv: RegistryDependencies["codexEnvironmentCommandEnv"];
  let codexEnvironmentCommandRunner: ThreadDirectoryServiceDependencies["codexEnvironmentCommandRunner"];
  let codexEnvironmentHydrationStore: ThreadDirectoryServiceDependencies["codexEnvironmentHydrationStore"];
  let tokenMiserDiagnostics: RegistryDependencies["tokenMiserDiagnostics"];
  let tokenMiserStore = options?.tokenMiserStore;
  let tokenMiserServiceValue: RegistryDependencies["tokenMiserService"];
  let automaticCommandTokenMiser: RegistryDependencies["automaticCommandTokenMiser"];
  let tokenMiserHookBridge: RegistryDependencies["tokenMiserHookBridge"];
  let tokenMiserCodeModeReducerDescriptorPath: RegistryDependencies["tokenMiserCodeModeReducerDescriptorPath"];
  let acpAvailableCommandsStore: RegistryDependencies["acpAvailableCommandsStore"];
  let mcpGatewayTools: RegistryDependencies["mcpGatewayTools"];
  let pdfToolMcpServer: RegistryDependencies["pdfToolMcpServer"];
  let messagingStore: RegistryDependencies["messagingStore"];
  let messagingArchiveCleaner: RegistryDependencies["messagingArchiveCleaner"];
  let appManagementHandler: RegistryDependencies["appManagementHandler"];
  let starMapHandler: RegistryDependencies["starMapHandler"];
  let createScheduledThreadActionFn: RegistryDependencies["createScheduledThreadActionFn"];
  let threadTitleGenerationService: RegistryDependencies["threadTitleGenerationService"];
  ownerAdmission = options?.ownerAdmission;
  // A marked folder stays marked; check the marker once per folder, not on
  // every ownership question maintenance asks.
  let fallbackOpenAIDecisionsUsageBatcher: OpenAIDecisionsUsageBatcher | undefined;
  let boundedCommandDecisionsUsageClosed = false;
  const recordBoundedCommandDecisionsUsage: OpenAIDecisionsUsageRecorder = (params) => {
    if (boundedCommandDecisionsUsageClosed) return;
    if (hasOpenAIDecisionsUsageRuntime()) {
      recordOpenAIDecisionsAttemptsUsage(params);
      return;
    }
    fallbackOpenAIDecisionsUsageBatcher ??= new OpenAIDecisionsUsageBatcher({
      write: (lines) => ports.recordOpenAIDecisionsUsageLines(lines),
      onWriteError: (error, lines, requests) => backendRegistryLog.warn("Token Miser decision usage batch not recorded", {
        lines,
        requests,
        error: error instanceof Error ? error.name : "unknown",
      }),
    });
    enqueueOpenAIDecisionsAttemptsUsage(fallbackOpenAIDecisionsUsageBatcher, params);
  };
  const flushBoundedCommandDecisionsUsageFn = async (): Promise<void> => {
    await Promise.all([
      fallbackOpenAIDecisionsUsageBatcher?.flush(),
      flushPendingOpenAIDecisionsUsage(),
    ]);
  };
  const closeBoundedCommandDecisionsUsageFn = async (): Promise<void> => {
    boundedCommandDecisionsUsageClosed = true;
    await Promise.all([
      fallbackOpenAIDecisionsUsageBatcher?.close(),
      flushPendingOpenAIDecisionsUsage(),
    ]);
  };
  const markedWorktreeFolders = new Set<string>();
  const managedMaintenanceRoots = options?.managedWorktreeRoots
    ?? (async () => {
      // A worktree folder adds its root once PwrAgent has marked it; the home
      // root and the folder's earlier `.pwragent/worktrees` stay managed so
      // worktrees created before still age out.
      let folder: ReturnType<ReturnType<typeof getDesktopSettingsService>["resolveWorktreeFolder"]>;
      try { folder = getDesktopSettingsService().resolveWorktreeFolder(); }
      catch { folder = undefined; }
      let marked = folder ? markedWorktreeFolders.has(folder.directory) : false;
      if (folder && !marked) {
        marked = await access(path.join(folder.directory, WORKTREE_FOLDER_MARKER)).then(() => true, () => false);
        if (marked) markedWorktreeFolders.add(folder.directory);
      }
      return [
        userHomeWorktreesRoot(),
        ...(folder ? [userHomeWorktreesRoot(folder.directory)] : []),
        ...(folder && marked ? [folder.directory] : []),
        resolveActiveProfilePath("worktrees"),
      ];
    });
  const readThreadArchivePolicy = options?.getThreadArchivePolicy ?? (() => {
    try { return getDesktopSettingsService().resolveThreadArchivePolicy(); }
    catch { return { ...DEFAULT_THREAD_ARCHIVE_POLICY }; }
  });
  const readCheckoutHibernationPolicy = options?.getCheckoutHibernationPolicy ?? (() => {
    try { return getDesktopSettingsService().resolveCheckoutHibernationPolicy(); }
    catch { return { ...DEFAULT_CHECKOUT_HIBERNATION_POLICY }; }
  });
  const processRuntimeIdentity = getProcessRuntimeIdentity();
  configStore = options?.configStore;
  const runtimeInstanceId =
    options?.runtimeInstanceId ?? processRuntimeIdentity.instanceId;
  archiveCleanupCheckpointStore = options?.archiveCleanupCheckpointStore === null ? undefined
    : options?.archiveCleanupCheckpointStore ?? (isAppStateInitialized() ? createArchiveCleanupCheckpointStorage() : undefined);
  projectHeldWakeupStore = options?.projectHeldWakeupStore === null ? undefined
    : options?.projectHeldWakeupStore ?? (isAppStateInitialized() ? createProjectHeldWakeupStorage() : undefined);
  restartContinuationStore = options?.restartContinuationStore === null ? undefined
    : options?.restartContinuationStore ?? (isAppStateInitialized() ? createRestartContinuationStorage() : undefined);
  const restartDispatchPlanOptions = options?.restartDispatchPlan ?? {};
  const registrySessionId = options?.registrySessionId ?? randomUUID();
  const runningTurnShutdownStopTimeoutMs =
    options?.runningTurnShutdownStopTimeoutMs
    ?? RUNNING_TURN_SHUTDOWN_STOP_TIMEOUT_MS;
  const resolveLiveProfileRuntimeInstanceIdsFn =
    options?.resolveLiveProfileRuntimeInstanceIds ??
    (() =>
      findLiveProfileRuntimeMarkers(resolveActiveProfileName()).map(
        (marker) => marker.instanceId,
      ));
  mcpConnectionService =
    options?.mcpConnectionService === null
      ? undefined
      : options?.mcpConnectionService ??
        (isAppStateInitialized() ? getMcpConnectionGatewayService() : undefined);
  initialize.push(() => {
    ports.mcpConnectionService?.setThreadRootsResolver?.(
      async (scope) => await ports.resolveThreadMcpRootDirectories(scope),
    );
  });
  providerThreadSnapshotStore =
    options?.providerThreadSnapshotStore === null
      ? undefined
      : options?.providerThreadSnapshotStore
        ?? (isAppStateInitialized()
          ? createProviderThreadSnapshotStorage()
          : undefined);
  retainedOwnerThreadStorage = options?.retainedOwnerThreadStorage === null ? undefined
    : options?.retainedOwnerThreadStorage ?? (isAppStateInitialized() ? createRetainedOwnerThreadStorage() : undefined);
  const replayClients = createReplayClientsFromEnv();
  const createsLiveCodexClient =
    !options?.codexClient && !replayClients?.codexClient;
  codexProtocolCaptureSession = createsLiveCodexClient
    ? new CodexProtocolCaptureSession()
    : undefined;
  const codexCapture = options?.codexClient
    || replayClients
    ? undefined
    : createProtocolCaptureFromEnv({
        backend: "codex",
        backendInstance: "default",
      });
  if (codexCapture) {
    captureStores.push(codexCapture.store);
  }
  const codexObserver = createCompositeJsonRpcObserver([
    codexCapture?.observer,
    codexProtocolCaptureSession?.observer,
    createProtocolLogObserverFromEnv({
      backend: "codex",
    }),
  ]);
  const settingsService = createsLiveCodexClient
    ? getDesktopSettingsService()
    : undefined;
  // Every harness reads PwrAgent's bundled skills from the PwrAgent root. A
  // registry built around injected clients writes nothing there.
  const writesBundledSkills = Boolean(settingsService);
  // The ACP listing is read before every prompt. Write the files, and mark
  // the set in use, at most once an hour.
  let listedSkillRoot: { at: number; root: Promise<string> } | undefined;
  const writeListedSkillRoot = async () => {
    const now = Date.now();
    if (!listedSkillRoot || now - listedSkillRoot.at > LISTED_SKILL_SET_REFRESH_MS) {
      const entry = { at: now, root: materializeBundledSkillSet().then(({ skillRoot }) => skillRoot) };
      listedSkillRoot = entry;
      entry.root.catch(() => {
        if (listedSkillRoot === entry) listedSkillRoot = undefined;
      });
    }
    return await listedSkillRoot.root;
  };
  const correspondenceStore = options?.correspondenceStore
    ?? new ThreadCorrespondenceStore(isAppStateInitialized()
      ? resolveActiveProfilePath("state/thread-correspondence")
      : undefined);
  const pendingEnvironmentLaunchStore = options?.pendingEnvironmentLaunchStore
    ?? new PendingEnvironmentLaunchStore(isAppStateInitialized()
      ? resolveActiveProfilePath("state/pending-environment-launches")
      : undefined);
  const tokenMiserStateDir =
    createsLiveCodexClient && isAppStateInitialized()
      ? resolveActiveProfilePath("state/token-miser")
      : undefined;
  const tokenMiserBridgeDescriptorPath = tokenMiserStateDir
    ? getTokenMiserBridgeDescriptorPath(
        tokenMiserStateDir,
        runtimeInstanceId,
      )
    : undefined;
  const tokenMiserActivationNonce = tokenMiserStateDir
    ? randomBytes(32).toString("base64url")
    : undefined;
  const resolveCodexDefaultModeRequestUserInputFn =
    options?.resolveCodexDefaultModeRequestUserInput ??
    (() => {
      try {
        return (
          settingsService?.resolveCodexDefaultModeRequestUserInput() ?? false
        );
      } catch (error) {
        backendRegistryLog.warn(
          "failed to resolve Codex default-mode request_user_input setting",
          {
            error: error instanceof Error ? error.message : String(error),
          },
        );
        return false;
      }
    });
  const resolveCodexAgentToolsMcpFn = options?.resolveCodexAgentToolsMcp ?? (() => {
    try {
      return settingsService?.resolveCodexAgentToolsMcp() ?? false;
    } catch (error) {
      backendRegistryLog.warn("failed to resolve Codex agent tools MCP setting", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  });
  // Pin the IPC opt-in for the owner lifetime. A rollback needs a cold
  // resume, so an already subscribed Codex session keeps its live grants.
  const codexAgentToolsNativeIpc = options?.codexAgentToolsNativeIpc
    ?? (settingsService?.pinCodexAgentToolsNativeIpc?.() === true);
  const resolveDefaultPrAutoDispatchEnabledFn =
    options?.resolveDefaultPrAutoDispatchEnabled ??
    (() => {
      try {
        return (
          settingsService?.resolveDefaultPrAutoDispatchEnabled()
          ?? DEFAULT_PR_AUTO_DISPATCH_ENABLED_FOR_NEW_THREADS
        );
      } catch (error) {
        backendRegistryLog.warn(
          "failed to resolve default Auto-fix PR setting",
          {
            error: error instanceof Error ? error.message : String(error),
          },
        );
        return DEFAULT_PR_AUTO_DISPATCH_ENABLED_FOR_NEW_THREADS;
      }
    });
  const resolveProviderModelDefaultsFn =
    options?.resolveProviderModelDefaults ??
    (() => settingsService?.resolveProviderModelDefaults() ?? {});
  const resolveHelperModelSettingsFn =
    options?.resolveHelperModelSettings ??
    (() => settingsService?.resolveHelperModelSettings?.() ?? { helpers: {} });
  const resolveTaskMonitorModelsFn =
    options?.resolveTaskMonitorModels ??
    (() => settingsService?.resolveTaskMonitorModels?.() ?? {});
  const resolvePassSetupVariablesToAgentsFn =
    options?.resolvePassSetupVariablesToAgents ??
    (() => settingsService?.resolvePassSetupVariablesToAgents?.() ?? true);
  const resolveUsageAccountGroupsFn = options?.resolveUsageAccountGroups
    ?? (() => settingsService?.resolveUsageAccountGroups?.() ?? {});
  const resolveProviderThreadModelMigrationsFn =
    options?.resolveProviderThreadModelMigrations ??
    (() => settingsService?.resolveProviderThreadModelMigrations() ?? {});
  const resolveCodexLocalModelIdsFn = options?.resolveCodexLocalModelIds
    ?? (() => settingsService?.resolveCodexLocalModelIds?.() ?? []);
  const resolveCodexModelProvidersFn = options?.resolveCodexModelProviders
    ?? (() => settingsService?.resolveCodexModelProviders?.() ?? []);
  // Classified against the same configured providers the OpenCode runtime
  // config uses, so both agree on each vault entry's id.
  const resolveOpenCodeVaultProvidersFn = options?.resolveOpenCodeVaultProviders
    ?? (() => classifyOpenCodeVaultProviderEndpoints({
      records: settingsService?.readApiKeyRecords?.() ?? [],
      coveredProviders: resolveCodexModelProvidersFn(),
    }));
  const resolveCodexModelProviderKeysFn = options?.resolveCodexModelProviderKeys
    ?? (async () => await settingsService?.resolveCodexModelProviderKeys?.() ?? {});
  const resolveCodexFastAllowedFn =
    options?.resolveCodexFastAllowed ??
    (() => settingsService?.resolveCodexFastAllowed() ?? true);
  const resolvePdfAnalysisEnabledFn =
    options?.resolvePdfAnalysisEnabled ??
    (() => {
      try {
        return (
          settingsService ?? getDesktopSettingsService()
        ).resolvePdfAnalysisEnabled();
      } catch (error) {
        backendRegistryLog.warn("failed to resolve PDF analysis setting", {
          error: error instanceof Error ? error.message : String(error),
        });
        return true;
      }
    });
  const acpSessionIdleCloseMs =
    options?.acpSessionIdleCloseMs ?? ACP_SESSION_IDLE_CLOSE_MS;
  const codexThreadIdleUnsubscribeMs =
    options?.codexThreadIdleUnsubscribeMs ?? CODEX_THREAD_IDLE_UNSUBSCRIBE_MS;
  const resolveTokenMiserBoundedCommands = options?.resolveTokenMiserBoundedCommands ?? (() => {
    try {
      return (settingsService ?? getDesktopSettingsService()).resolveTokenMiserBoundedCommands();
    } catch {
      return false;
    }
  });
  const resolveTokenMiserEnabledFn = options?.resolveTokenMiserEnabled ?? (() => {
    try {
      return (
        settingsService ?? getDesktopSettingsService()
      ).resolveTokenMiserEnabled();
    } catch (error) {
      backendRegistryLog.warn("failed to resolve Token Miser setting", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  });
  const resolveCodexAppServerRecycleSettingsFn =
    options?.resolveCodexAppServerRecycleSettings ?? (() => {
      try {
        return (
          settingsService ?? getDesktopSettingsService()
        ).resolveCodexAppServerRecycleSettings();
      } catch (error) {
        backendRegistryLog.warn("failed to resolve Codex app server recycle settings", {
          error: error instanceof Error ? error.message : String(error),
        });
        return DEFAULT_CODEX_APP_SERVER_RECYCLE_SETTINGS;
      }
    });
  const resolveTokenMiserDefaultEnabledFn = () => {
    try {
      return (
        settingsService ?? getDesktopSettingsService()
      ).resolveTokenMiserDefaultEnabled();
    } catch (error) {
      backendRegistryLog.warn(
        "failed to resolve Token Miser thread default setting",
        {
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return true;
    }
  };
  const resolveTokenMiserPollingReviewsEnabledFn =
    options?.resolveTokenMiserPollingReviewsEnabled
    ?? (() => {
      try {
        return (
          settingsService ?? getDesktopSettingsService()
        ).resolveTokenMiserPollingReviewsEnabled?.() ?? false;
      } catch (error) {
        backendRegistryLog.warn(
          "failed to resolve Token Miser polling review setting",
          {
            error: error instanceof Error ? error.message : String(error),
          },
        );
        return false;
      }
    });
  const resolveManagedTokenMiserActivationRequiredFn =
    options?.resolveManagedTokenMiserActivationRequired
    ?? (() => settingsService?.requiresManagedTokenMiserActivation() ?? false);
  const markManagedCodexRuntimeSwitchCompleteFn =
    options?.markManagedCodexRuntimeSwitchComplete
    ?? (() => settingsService?.markManagedCodexRuntimeSwitchComplete());
  // A replay or test registry has no settings service and therefore no
  // startup discovery to wait for: its summary is final the moment it is
  // read, never pending.
  const resolveCodexDiscoveryPendingFn =
    options?.resolveCodexDiscoveryPending
    ?? (() => settingsService?.isCodexDiscoveryPending() ?? false);
  const resolveToolOutputAlertPolicyFn =
    options?.resolveToolOutputAlertPolicy ??
    (() => {
      try {
        if (options?.configStore) {
          return resolveToolOutputAlertPolicy(
            options.configStore.read("general"),
          );
        }
        return (
          settingsService ?? getDesktopSettingsService()
        ).resolveToolOutputAlertPolicy();
      } catch (error) {
        backendRegistryLog.warn(
          "failed to resolve tool-output alert settings",
          {
            error: error instanceof Error ? error.message : String(error),
          },
        );
        return DESKTOP_TOOL_OUTPUT_ALERT_POLICY_DEFAULT;
      }
    });
  const resolveSpendAlertPolicyFn =
    options?.resolveSpendAlertPolicy ??
    (() => {
      try {
        if (options?.configStore) {
          return resolveSpendAlertPolicy(
            options.configStore.read("general"),
          );
        }
        if (settingsService) {
          return typeof settingsService.resolveSpendAlertPolicy === "function"
            ? settingsService.resolveSpendAlertPolicy()
            : DESKTOP_SPEND_ALERT_POLICY_DEFAULT;
        }
        return getDesktopSettingsService().resolveSpendAlertPolicy();
      } catch (error) {
        backendRegistryLog.warn(
          "failed to resolve spend alert settings",
          {
            error: error instanceof Error ? error.message : String(error),
          },
        );
        return DESKTOP_SPEND_ALERT_POLICY_DEFAULT;
      }
    });
  const spendAlertPolicy = resolveSpendAlertPolicyFn();
  const toolOutputAlertPolicy = resolveToolOutputAlertPolicyFn();
  initialize.push(() => {
    if (options?.configStore) {
      ports.unsubscribers.push(
        options.configStore.subscribe(["general"], () => {
          ports.spendAlertPolicy = ports.resolveSpendAlertPolicyFn();
          ports.toolOutputAlertPolicy = ports.resolveToolOutputAlertPolicyFn();
        }),
      );
    } else if (typeof settingsService?.onConfigWritten === "function") {
      ports.unsubscribers.push(
        settingsService.onConfigWritten(() => {
          ports.spendAlertPolicy = ports.resolveSpendAlertPolicyFn();
          ports.toolOutputAlertPolicy = ports.resolveToolOutputAlertPolicyFn();
        }),
      );
    }
  });
  const codexCommand = settingsService?.resolveCodexCommandPreference();
  const resolveHostSpawnEnvFn =
    typeof settingsService?.resolveHostSpawnEnvAsync === "function"
      ? async () => await settingsService.resolveHostSpawnEnvAsync()
      : typeof settingsService?.resolveTerminalSpawnEnvAsync === "function"
        ? async () => await settingsService.resolveTerminalSpawnEnvAsync()
        : typeof settingsService?.resolveCodexSpawnEnvAsync === "function"
          ? async () => await settingsService.resolveCodexSpawnEnvAsync()
          : undefined;
  const codexEnv =
    typeof settingsService?.readHostSpawnEnvSnapshot === "function"
      ? settingsService.readHostSpawnEnvSnapshot()
      : typeof settingsService?.readCodexSpawnEnvSnapshot === "function"
      ? settingsService.readCodexSpawnEnvSnapshot()
      : typeof settingsService?.resolveCodexSpawnEnv === "function"
      ? settingsService.resolveCodexSpawnEnv()
      : undefined;
  const attachTokenMiserBridge = (env: NodeJS.ProcessEnv | undefined) =>
    tokenMiserBridgeDescriptorPath
      ? {
          ...withTokenMiserBridgeDescriptorEnv(env, tokenMiserBridgeDescriptorPath),
          [CODEX_TOKEN_MISER_INTERPRETER_ENV]: process.execPath,
        }
      : env;
  const codexSpawnEnv = attachTokenMiserBridge(codexEnv);
  resolveCodexRuntimeCommandFn =
    options?.resolveCodexRuntimeCommand
    ?? (settingsService
      ? async () => {
            const selected = await settingsService.resolveCodexCommand();
            const pinned = getOwnerHostServices().runtimePolicy?.codexCommand;
            if (pinned && selected.command !== pinned) throw new Error("The configured Outpost Codex executable is unavailable; refusing to launch another installation.");
            return selected;
          }
      : undefined);
  if (tokenMiserStateDir && settingsService && resolveHostSpawnEnvFn) {
    resolveTokenMiserCodexRuntimeFn = async () => {
      const [resolvedCommand, resolvedEnv] = await Promise.all([
        settingsService.resolveCodexCommand(),
        resolveHostSpawnEnvFn(),
      ]);
      return {
        codexCommand: resolvedCommand.command,
        codexEnv: resolvedEnv,
      };
    };
  }
  codexEnvironmentCommandEnv = codexEnv;
  codexEnvironmentCommandRunner = options?.codexEnvironmentCommandRunner;
  codexEnvironmentHydrationStore =
    options?.codexEnvironmentHydrationStore ??
    createDefaultCodexEnvironmentHydrationStore();
  const codexHome = codexEnv?.CODEX_HOME?.trim() || undefined;
  const openAiProviderEnabled = getOwnerHostServices().runtimePolicy?.codexOpenAiProviderEnabled !== false;
  const localFilePrivateStorageRoots = [resolveActiveProfilePath("state/agent-memory"), ...(codexHome ? [codexHome] : [])];
  const clientVersion =
    typeof app?.getVersion === "function" ? app.getVersion() : "0.0.0";
  const createCodexClient = (provider?: CodexModelProviderSettings): CodexAppServerClient => {
    const providerRuntime = provider
      ? createProviderRuntimeResourceController({
          provider,
          resolveProvider: (target) => ports.codexModelProviderCatalog.resolveRuntimeProvider(target),
        })
      : undefined;
    const client = new CodexAppServerClient({
      assertOwnerAdmission: () => ports.assertThreadOwnership(),
      resolveThreadResumeConfig: (threadId, config) => ports.resolveCodexAgentToolsMcpResumeConfig(threadId, config),
      args: settingsService ? undefined : buildCodexClientArgs(codexEnv, [], [], getOwnerHostServices().runtimePolicy),
      command: codexCommand,
      portableDiscovery: () => providerRuntime?.isPortableDiscovery() ?? false,
      connectionObserver: codexObserver,
      env: codexSpawnEnv,
      resolveArgs: async (env, command) => {
        const configOverrides = settingsService?.resolveCodexConfigOverrides?.() ?? [];
        const args = buildCodexClientArgs(
            env,
            configOverrides,
            filterProvidersForHarness(settingsService?.resolveCodexModelProviders?.() ?? [], "codex"),
            getOwnerHostServices().runtimePolicy,
          );
        if (tokenMiserStateDir) {
          const legacy = await listLegacyCodexTokenMiserPlugins({ command, env }).catch(() => []);
          args.push(...legacyCodexTokenMiserDisableArgs(legacy));
          const hooksOverridden = configOverrides.some((override) =>
            /^hooks(?:\s*=|\.(?:state|PreToolUse|PostToolUse)(?:\s*=|\.))/.test(override));
          const automatic = process.platform !== "win32" && resolveTokenMiserBoundedCommands();
          const legacyFallback = process.platform !== "win32" && resolveTokenMiserEnabledFn()
            && !resolveManagedTokenMiserActivationRequiredFn();
          if (!hooksOverridden && (automatic || legacyFallback)) {
            args.push(...codexTokenMiserHookLaunchArgs(automatic));
          }
        }
        if (!provider || !providerRuntime) return args;
        const prepared = await providerRuntime.acquire(env?.[codexModelProviderApiKeyEnv(provider.id)]);
        try {
          const nativeMcpNames = provider.compatibility === "bonsai" && !prepared.portableDiscovery
            ? await ports.codexClient.readConfiguredMcpServerNames?.() ?? [] : [];
          return [
            ...args,
            ...bonsaiNativeMcpOverrides(nativeMcpNames).flatMap((override) => ["-c", override]),
            ...prepared.overrides.flatMap((override) => ["-c", override]),
          ];
        } catch (error) {
          await providerRuntime.release().catch(() => undefined);
          throw error;
        }
      },
      resolveCommand: settingsService
        ? async () => {
            const selected = await settingsService.resolveCodexCommand();
            const pinned = getOwnerHostServices().runtimePolicy?.codexCommand;
            if (pinned && selected.command !== pinned) throw new Error("The configured Outpost Codex executable is unavailable; refusing to launch another installation.");
            return selected;
          }
        : undefined,
      resolveEnv: settingsService && resolveHostSpawnEnvFn
        ? async () => {
            // Shared history links are in place before Codex opens its home.
            await settingsService.prepareCodexHomeOverlay?.().catch(() => undefined);
            return attachTokenMiserBridge({
              ...await resolveHostSpawnEnvFn(),
              // Model provider keys go to the App Server alone.
              ...await settingsService.resolveCodexModelProviderEnv?.(),
            })!;
          }
        : undefined,
      resolveModelProviderIds: () => new Set(
        filterProvidersForHarness(settingsService?.resolveCodexModelProviders?.() ?? [], "codex")
          .map((provider) => provider.id),
      ),
      // Codex reaches PwrAgent through dynamic tools, so the skills PwrAgent
      // ships reach it as files under a root it scans.
      resolveSkillExtraRoots: settingsService
        ? async () => [(await materializeBundledSkillSet()).skillRoot]
        : undefined,
      clientVersion,
      readHelperModelSettings: () => ports.resolveHelperModelSettingsFn(),
      passSetupVariablesToAgents: () => ports.resolvePassSetupVariablesToAgentsFn(),
      resolveUsageAccountKey: () => ports.captureUsageAccount("codex"),
      resolvePwrdrvrTokenMiserActivationNonce: () =>
        ports.resolveTokenMiserEnabledFn()
          ? tokenMiserActivationNonce
          : undefined,
      // Fire the bootstrap gate at the client level too, not just the
      // listThreads layer. Startup and explicit Settings/setup discovery
      // may initialize this client; ordinary backend summaries are passive.
      isCodexBootstrapDeferred: () => ports.isCodexBootstrapDeferredFn(),
    });
    if (providerRuntime) {
      const close = client.close.bind(client);
      client.close = async () => {
        try { await close(); } finally { await providerRuntime.release(); }
      };
      client.onAppServerUnexpectedExit(() => {
        void providerRuntime.release().catch((error) => backendRegistryLog.warn("Provider runtime cleanup failed", { error: String(error) }));
      });
    }
    return client;
  };
  // Each runtime replaces its app server when the Codex installation under
  // it changes, draining work on the old process instead of stopping it.
  const generationLog = getMainLogger("pwragent:codex-generations");
  const createCodexGenerations = (provider?: CodexModelProviderSettings): CodexAppServerClient =>
    createCodexAppServerGenerationPool(() => createCodexClient(provider), {
      isThreadBusy: (threadId) => ports.codexThreadNeedsLiveEvents(threadId),
      isThreadPinned: (threadId) => ports.codexThreadBoundToAppServer(threadId),
      resolveRecycleSettings: () => resolveCodexAppServerRecycleSettingsFn(),
      ...(!provider && openAiProviderEnabled ? { onLiveTick: () => ports.revalidateLiveCodexModelCatalog() } : {}),
      onGenerationPromoted: (event) => {
        if (provider) return;
        ports.handleCodexAppServerGenerationPromoted(event);
        const { current } = event;
        if (current?.version) settingsService?.noteRunningCodexVersion(current.command, current.version);
      },
      logger: {
        info: (message, fields) => generationLog.info(message, { ...fields, ...(provider ? { provider: provider.id } : {}) }),
        warn: (message, fields) => generationLog.warn(message, { ...fields, ...(provider ? { provider: provider.id } : {}) }),
      },
    });
  const codexClient: RegistryDependencies["codexClient"] = options?.codexClient ?? replayClients?.codexClient ?? createProviderRuntimeClient(
    createCodexGenerations(),
    {
      resolveProviders: () => filterProvidersForHarness(
        settingsService?.resolveCodexModelProviders?.() ?? [],
        "codex",
      ),
      create: createCodexGenerations,
      resolveTitleHelperModels: () => {
        const settings = ports.resolveHelperModelSettingsFn();
        return [settings.helpers.thread_titles?.model, settings.defaultModel];
      },
      openAiProviderEnabled,
    },
  );
  initialize.push(() => {
    if (typeof settingsService?.onCodexModelProviderKeysChanged === "function") {
      ports.unsubscribers.push(settingsService.onCodexModelProviderKeysChanged(() => {
        ports.codexModelProviderKeysRead = undefined;
        ports.codexModelProviderCatalog?.invalidate();
        ports.acpBackend.invalidateOpenCodeRuntimeConfig();
        void ports.invalidateProviderRuntimeSelections({
          acp: false,
          codex: true,
        }).catch((error) => {
          backendRegistryLog.warn("Codex reconnect after a provider key change failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }));
    }
    if (typeof settingsService?.onOpenCodeVaultConfigChanged === "function") {
      ports.unsubscribers.push(settingsService.onOpenCodeVaultConfigChanged(() => {
        ports.codexModelProviderCatalog?.invalidateStandaloneDiscovery();
        ports.acpBackend.invalidateOpenCodeRuntimeConfig();
        void ports.emit({
          backend: "acp:opencode",
          notification: { method: "backend/providerStatus/updated", params: { backend: "acp:opencode" } },
        }).catch(() => undefined);
      }));
    }
    if (typeof settingsService?.onCodexModelProviderCatalogRefresh === "function") {
      ports.unsubscribers.push(settingsService.onCodexModelProviderCatalogRefresh(async (providerIds) => {
        const configuredProviders = ports.resolveCodexModelProvidersFn();
        const codexProviders = filterProvidersForHarness(configuredProviders, "codex");
        const openCodeProviders = filterProvidersForHarness(configuredProviders, "opencode");
        const openCodeOnlyProviders = openCodeProviders.filter((provider) => !providerRunsOnHarness(provider, "codex"));
        const coveredBaseUrls = openCodeProviders.map((provider) => provider.baseUrl);
        const requestedIds = providerIds && providerIds.length > 0 ? new Set(providerIds) : undefined;
        const codexIds = new Set(codexProviders.map((provider) => provider.id));
        const requestedCodexIds = requestedIds
          ? [...requestedIds].filter((id) => codexIds.has(id))
          : undefined;
        const shouldRefreshCodex = requestedIds === undefined || (requestedCodexIds?.length ?? 0) > 0;
        const requestedOpenCodeOnlyProviders = requestedIds
          ? openCodeOnlyProviders.filter((provider) => requestedIds.has(provider.id))
          : openCodeOnlyProviders;
        const shouldRefreshOpenCodeOnly = requestedOpenCodeOnlyProviders.length > 0;

        // Classify standalone vault keys without reading secrets so refreshing
        // one configured provider or one vault key never fans out across all
        // unrelated vault endpoints or keychain entries.
        const matchingVaultEntries = requestedIds
          ? classifyOpenCodeVaultRecords({
              records: settingsService?.readApiKeyRecords?.() ?? [],
              coveredProviders: configuredProviders,
            }).kept.filter((entry) => requestedIds.has(entry.providerId))
          : undefined;
        const shouldRefreshStandalone = requestedIds === undefined || (matchingVaultEntries?.length ?? 0) > 0;

        const refreshCodex = shouldRefreshCodex
          ? ports.refreshCodexProviderCatalogs({
              rereadProviders: requestedCodexIds ?? true,
            }).catch((error: unknown) => {
              backendRegistryLog.debug("Codex catalog refresh fell back to configured provider endpoints", {
                error: error instanceof Error ? error.message : String(error),
              });
              return ports.codexModelProviderCatalog.listModelOptions().catch(() => []);
            })
          : Promise.resolve();

        const refreshOpenCodeOnly = shouldRefreshOpenCodeOnly
          ? (async () => {
              for (const provider of requestedOpenCodeOnlyProviders) {
                ports.codexModelProviderCatalog.invalidateProvider(provider.id);
              }
              await ports.codexModelProviderCatalog
                .discoverProviders(requestedOpenCodeOnlyProviders)
                .catch(() => undefined);
            })()
          : Promise.resolve();

        const refreshStandaloneVault = shouldRefreshStandalone
          ? (async () => {
              if (matchingVaultEntries) {
                for (const entry of matchingVaultEntries) {
                  ports.codexModelProviderCatalog.invalidateStandaloneDiscovery(entry.target.baseUrl);
                }
              } else {
                ports.codexModelProviderCatalog.invalidateStandaloneDiscovery();
              }
              const vaultEntries = await settingsService
                ?.resolveEligibleOpenCodeVaultEntries?.(
                  coveredBaseUrls,
                  matchingVaultEntries
                    ? { onlyProviderIds: matchingVaultEntries.map((entry) => entry.providerId) }
                    : undefined,
                )
                .catch(() => []) ?? [];
              await Promise.all(
                vaultEntries.map(async (entry) => {
                  const target = resolveOpenCodeStandaloneVaultTarget(entry.record);
                  if (!target) return;
                  await ports.codexModelProviderCatalog
                    .discoverStandaloneEndpointModels(target.baseUrl, entry.secret)
                    .catch(() => []);
                }),
              );
            })()
          : Promise.resolve();

        await Promise.all([refreshCodex, refreshOpenCodeOnly, refreshStandaloneVault]);
        if (shouldRefreshOpenCodeOnly) ports.observeProviderCatalogs();
        if (shouldRefreshCodex || shouldRefreshOpenCodeOnly || shouldRefreshStandalone) {
          ports.acpBackend.invalidateOpenCodeRuntimeConfig();
          await ports.emit({
            backend: "acp:opencode",
            notification: { method: "backend/providerStatus/updated", params: { backend: "acp:opencode" } },
          });
        }
      }));
    }
  });
  initialize.push(() => {
    if (ports.codexClient.onAppServerUnexpectedExit) {
      ports.unsubscribers.push(
        ports.codexClient.onAppServerUnexpectedExit((threadIds) => {
          void ports.handleCodexAppServerUnexpectedExit(threadIds).catch((error) => {
            backendRegistryLog.warn("Codex app server exit cleanup failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }),
      );
    }
  });
  const watchManagedCodexRuntime =
    options?.watchManagedCodexRuntime
    ?? (typeof settingsService?.watchManagedCodexRuntime === "function"
      ? settingsService.watchManagedCodexRuntime.bind(settingsService)
      : undefined);
  initialize.push(() => {
    if (watchManagedCodexRuntime) {
      ports.unsubscribers.push(
        watchManagedCodexRuntime((change) => {
          backendRegistryLog.info("managed Codex selection changed", {
            enabled: change.enabled,
            reason: change.reason,
            version: change.runtime?.metadata.version,
          });
          ports.codexRuntimeRestartPending = true;
          ports.managedCodexRuntimeSwitchPending = true;
          ports.redescribeCachedCodexRuntime(change.runtime);
          return ports.requestCodexRuntimeSwitch();
        }),
      );
    }
  });
  if (tokenMiserStateDir) {
    tokenMiserDiagnostics = new TokenMiserDiagnostics({
      filePath: path.join(tokenMiserStateDir, TOKEN_MISER_DIAGNOSTICS_DIRNAME, `${runtimeInstanceId}.jsonl`),
      isEnabled: () => {
        try {
          return ports.resolveTokenMiserEnabledFn()
            && ((settingsService ?? getDesktopSettingsService()).resolveTokenMiserDiagnosticsEnabled?.() ?? false);
        } catch { return false; }
      },
      onError: () => backendRegistryLog.warn("Token Miser diagnostic batch could not be saved"),
    });
    tokenMiserStore = createTokenMiserStorage(
      path.join(tokenMiserStateDir, "objects"),
      {
        onMetadataUpdated: async (metadata, reason) => {
          if (reason === "retrieval") ports.tokenMiserDiagnostics?.recordRetrieval(metadata);
          ports.rememberActiveTokenMiserReplayEntry(metadata);
          // Restoring or stopping replay tracking only closes replay counting
          // (not rendered on gate cards or usage lines). Flushing only commits
          // replay deltas that were already queued when reason === "replay".
          if (reason === "restore-stop" || reason === "stopped" || reason === "flushed") {
            return;
          }
          ports.rememberPendingTokenMiserInterception(metadata);
          // A replay-counter write changes nothing the gate card or its usage
          // line renders, and it fires once per active gate per model
          // request. Republishing the whole ledger for each one turned a
          // single usage event into N pricing reads and 2N notifications;
          // `recordTokenMiserParentModelRequest` already emits once for the
          // whole batch.
          if (reason === "replay") {
            return;
          }
          try {
            await ports.publishLiveTokenMiserLedgerEntryInOrder(metadata);
          } catch (error) {
            backendRegistryLog.warn("live Token Miser ledger publish failed", {
              error: error instanceof Error ? error.message : String(error),
              objectId: metadata.objectId,
              threadId: metadata.threadId,
            });
          }
        },
        onCodeModeObservationUpdated: (observation) => {
          // Persist the observation before Codex receives its result, but do
          // not make the reducer response wait for a full accounting read
          // and renderer notification. Those are observational UI work.
          void ports.emitThreadToolAccountingUpdated({
            backend: "codex",
            threadId: observation.threadId,
          }).catch((error) => {
            backendRegistryLog.warn("live Code Mode accounting publish failed", {
              error: error instanceof Error ? error.message : String(error),
              threadId: observation.threadId,
            });
          });
        },
        onBoundedCommandAccountingUpdated: ({ backend, threadId }) => {
          void ports.publishLocalEvent({ backend, notification: {
            method: "thread/pricing/updated", params: { threadId, displayInvalidated: true, pricing: { lines: [], summaries: [] } },
          } }).catch((error) => backendRegistryLog.warn("Could not publish bounded command accounting", { error: String(error) }));
        },
      },
    );
    const tokenMiserService = new TokenMiserService({
      diagnostics: tokenMiserDiagnostics,
      store: tokenMiserStore,
      isEnabled: () => ports.resolveTokenMiserEnabledFn(),
      isFocusedEnabled: () => {
        try {
          return (settingsService ?? getDesktopSettingsService())
            .resolveTokenMiserFocusedSummariesEnabled?.() ?? false;
        } catch {
          return false;
        }
      },
      isEnabledByDefault: () => ports.resolveTokenMiserDefaultEnabledFn(),
      // A thread can override the inherited default while the experiment is
      // available; the global experimental flag remains the outer gate.
      isEnabledForThread: async (threadId) =>
        await ports.resolveTokenMiserThreadOverride("codex", threadId),
      getParentCumulativeInputTokens: (threadId) =>
        ports.liveThreadReplayInputCursor.get(
          ["codex", threadId].join(":"),
        )?.cumulativeInputTokens,
      resolveParentModel: (threadId) =>
        ports.resolveTokenMiserParentModel(threadId),
      codeModeGroupingVersion: () =>
        ports.tokenMiserCodeModeGroupingVersion,
      postToolUseExactOutputVersion: () =>
        ports.tokenMiserPostToolUseExactOutputVersion,
      onCodeModeOutputObserved: (payload) => {
        threadUsageLedger.observeCodexCodeModeOutput(payload);
      },
      onFocusedInference: (params) => ports.recordTokenMiserHelperInference(params),
      generateSummary: async (params) => {
        if (!ports.codexClient.generateStructuredObject) {
          return {
            status: "unavailable",
            reason: "codex_structured_generation_unavailable",
          };
        }
        return await ports.codexClient.generateStructuredObject({
          ...params,
          isMatch: (record) =>
            params.schema.properties && "answers" in (params.schema.properties as Record<string, unknown>)
              ? Array.isArray(record.answers)
              : (record.disposition === "pass_through"
              || record.disposition === "summarize")
            && typeof record.summary === "string"
            && Array.isArray(record.usefulDetails)
            && (
              !Array.isArray(params.schema.required)
              || !params.schema.required.includes("members")
              || Array.isArray(record.members)
            ),
        });
      },
    });
    tokenMiserServiceValue = tokenMiserService;
    const isLegacyCodexTokenMiserActive = () =>
      ports.resolveTokenMiserEnabledFn()
      && ports.tokenMiserReducerCapabilityState === "supported";
    automaticCommandTokenMiser = new AutomaticCommandTokenMiser({
      store: tokenMiserStore,
      isEnabledForThread: async (backend, threadId) => {
        if (!ports.resolveTokenMiserBoundedCommands() && !ports.resolveTokenMiserEnabledFn()) {
          return false;
        }
        if (backend === "codex" && isLegacyCodexTokenMiserActive()) {
          return false;
        }
        return ports.resolveAutomaticTokenMiserEnabled(
          backend,
          await ports.resolveTokenMiserThreadOverride(backend, threadId),
        );
      },
      resolveParentModel: (backend, threadId) =>
        ports.resolveTokenMiserParentModel(threadId, backend),
      getParentCumulativeInputTokens: (backend, threadId) =>
        ports.liveThreadReplayInputCursor.get(
          [backend, threadId].join(":"),
        )?.cumulativeInputTokens,
      resolveHelper: (caller) => ports.resolveBoundedCommandHelper(caller),
    });
    tokenMiserHookBridge = new TokenMiserHookBridge({
      stateDir: tokenMiserStateDir,
      service: tokenMiserService,
      instanceId: runtimeInstanceId,
      activationNonce: tokenMiserActivationNonce,
      handleAntigravityPreToolUse: async (payload) => {
        if (!automaticCommandTokenMiser || !payload || typeof payload !== "object") {
          return { decision: "ask" };
        }
        const record = payload as Record<string, unknown>;
        const conversationId = typeof record.conversationId === "string" ? record.conversationId.trim() : "";
        const toolCall = record.toolCall && typeof record.toolCall === "object"
          ? record.toolCall as Record<string, unknown>
          : undefined;
        const toolCallId = typeof toolCall?.id === "string" ? toolCall.id.trim() : "";
        const toolName = typeof toolCall?.name === "string" ? toolCall.name.trim() : "run_command";
        const args = toolCall?.args && typeof toolCall.args === "object"
          ? toolCall.args as Record<string, unknown>
          : undefined;
        const commandLine = typeof args?.CommandLine === "string" ? args.CommandLine : "";
        if (!conversationId || !toolCallId || !commandLine) {
          return { decision: "ask" };
        }
        const threadId = acpBackend.resolveSessionIdForProtocolSessionId(
          "acp:antigravity",
          conversationId,
        );
        if (!threadId) {
          return { decision: "ask" };
        }
        const turnId = context.turnState.activeTurnIdForThread({
          backend: "acp:antigravity",
          threadId,
        });
        if (!turnId) {
          return { decision: "ask" };
        }
        const prepared = await automaticCommandTokenMiser.prepareCommand({
          backend: "acp:antigravity",
          threadId,
          turnId,
          toolUseId: toolCallId,
          toolName,
          command: commandLine,
          isDaemon: args?.IsDaemon === true,
        });
        return prepared
          ? { decision: "ask", overwrite: { CommandLine: prepared.wrappedCommand } }
          : { decision: "ask" };
      },
      handleOpenCodePreToolUse: async (payload) => {
        if (!automaticCommandTokenMiser) return undefined;
        const parsed = parseOpenCodePreToolUsePayload(payload);
        if (!parsed) return undefined;
        const threadId = acpBackend.resolveSessionIdForProtocolSessionId(
          "acp:opencode",
          parsed.sessionId,
        );
        if (!threadId) return undefined;
        const turnId = context.turnState.activeTurnIdForThread({
          backend: "acp:opencode",
          threadId,
        });
        if (!turnId) return undefined;
        const prepared = await automaticCommandTokenMiser.prepareCommand({
          backend: "acp:opencode",
          threadId,
          turnId,
          toolUseId: parsed.toolUseId,
          toolName: parsed.toolName,
          command: parsed.command,
        });
        return prepared ? { command: prepared.wrappedCommand } : undefined;
      },
      handleOpenCodePostToolUse: async (payload) => {
        if (!automaticCommandTokenMiser) return;
        const parsed = parseOpenCodePostToolUsePayload(payload);
        if (!parsed) return;
        const threadId = acpBackend.resolveSessionIdForProtocolSessionId(
          "acp:opencode",
          parsed.sessionId,
        );
        if (!threadId) return;
        await automaticCommandTokenMiser.confirmToolCompletion({
          backend: "acp:opencode",
          threadId,
          toolUseId: parsed.toolUseId,
          output: parsed.output,
        });
      },
      handleCodexPreToolUse: async (payload) => {
        if (!automaticCommandTokenMiser || isLegacyCodexTokenMiserActive()) return undefined;
        const parsed = parseCodexPreToolUsePayload(payload);
        if (!parsed) return undefined;
        const turnId = parsed.turnId || context.turnState.activeTurnIdForThread({
          backend: "codex",
          threadId: parsed.threadId,
        }) || "";
        if (!turnId) return undefined;
        const prepared = await automaticCommandTokenMiser.prepareCommand({
          backend: "codex",
          threadId: parsed.threadId,
          turnId,
          toolUseId: parsed.toolUseId,
          toolName: "Bash",
          command: parsed.command,
          tty: parsed.tty,
        });
        return prepared
          ? buildCodexPreToolUseRewriteOutput(parsed.toolInput, prepared.wrappedCommand)
          : undefined;
      },
      handleCodexPostToolUse: async (payload) => {
        const parsed = parseCodexPostToolUsePayload(payload);
        if (!parsed) return;
        await ports.confirmCodexAutomaticCommand({
          threadId: parsed.threadId,
          toolUseId: parsed.toolUseId,
          output: serializeToolResponse(parsed.toolResponse),
        });
      },
    });
    tokenMiserCodeModeReducerDescriptorPath =
      tokenMiserHookBridge.codeModeReducerDescriptorPath;
  }
  if (!automaticCommandTokenMiser && tokenMiserStore) {
    automaticCommandTokenMiser = new AutomaticCommandTokenMiser({
      store: tokenMiserStore,
      isEnabledForThread: async (backend, threadId) => {
        if (!ports.resolveTokenMiserBoundedCommands() && !ports.resolveTokenMiserEnabledFn()) {
          return false;
        }
        if (
          backend === "codex"
          && ports.resolveTokenMiserEnabledFn()
          && ports.tokenMiserReducerCapabilityState === "supported"
        ) {
          return false;
        }
        return ports.resolveAutomaticTokenMiserEnabled(
          backend,
          await ports.resolveTokenMiserThreadOverride(backend, threadId),
        );
      },
      resolveParentModel: (backend, threadId) =>
        ports.resolveTokenMiserParentModel(threadId, backend),
      getParentCumulativeInputTokens: (backend, threadId) =>
        ports.liveThreadReplayInputCursor.get(
          [backend, threadId].join(":"),
        )?.cumulativeInputTokens,
      resolveHelper: (caller) => ports.resolveBoundedCommandHelper(caller),
    });
  }
  const acpWorktreeRepositoryResolver =
    options?.acpWorktreeRepositoryResolver ??
    resolveWorktreeRepositoryDirectory;
  acpAvailableCommandsStore =
    options?.acpAvailableCommandsStore === null
      ? undefined
      : options?.acpAvailableCommandsStore ??
        (isAppStateInitialized()
          ? createAcpAvailableCommandsStorage()
          : undefined);
  const acpAvailableCommandProbeBudgetMs =
    options?.acpAvailableCommandProbeBudgetMs
    ?? ACP_AVAILABLE_COMMAND_PROBE_BUDGET_MS;
  const overlayStore = wrapCodexProviderUsageAttribution(
    options?.overlayStore ?? getDesktopOverlayStore(),
    (line) => ports.attributeCodexProviderUsage(line),
  );
  const gatewayConnections = mcpConnectionService;
  if (gatewayConnections?.requestGatewayToolOperation) {
    mcpGatewayTools = new McpGatewayToolService({
      connections: {
        requestGatewayToolOperation: (params) => gatewayConnections.requestGatewayToolOperation!(params),
        observeGatewaySelection: (id, key) => gatewayConnections.observeGatewaySelection?.(id, key),
      },
      selectedConnections: async (context) => {
        if (!ports.isLiveDynamicToolCall(context.backend, context)) {
          if (context.recheckScriptAccess) throw new ScriptToolError("CAPABILITY_DENIED");
          throw new Error("MCP gateway tools require an active turn on the owning thread.");
        }
        const denied = await ports.dynamicToolPermissionDenied(context.backend, "mcp_connections", {
          ...context, tool: "call_mcp_tool",
        });
        if (denied) {
          if (context.recheckScriptAccess) throw new ScriptToolError("CAPABILITY_DENIED");
          throw new Error(agentToolPermissionDeniedMessage("call_mcp_tool", denied));
        }
        const selected = await ports.readMcpGatewaySelection(context);
        // The turn may have ended during the permission or selection read.
        if (context.recheckScriptAccess && !ports.isLiveDynamicToolCall(context.backend, context)) {
          throw new ScriptToolError("CAPABILITY_DENIED");
        }
        return selected;
      },
      scopeKey: (context) => {
        const access = ports.taskMonitorForThread(context)?.mcpAccess;
        return JSON.stringify(["gateway", context.backend, context.threadId, ...(access ? [{
          selectionOwner: access.selectionOwner, connectionIds: access.connectionIds,
          grantedConnectionIds: access.automation?.grantedConnectionIds, readOnly: true,
        }] : [])]);
      },
      serverNameInAgent: (connectionId, context) => ports.threadMcpServerNameInAgent(connectionId, context),
      contextAllowed: (context) => isAgentToolAdvertisedLocally(READ_MCP_CONTEXT) && !ports.isTaskMonitorThread(context),
      toolAllowed: (tool, context) => !ports.isTaskMonitorThread(context)
        || (tool.definition.annotations?.readOnlyHint === true && tool.definition.annotations.destructiveHint !== true),
      approve: (invocation, context, signal, annotations, catalogRevision, consentRevision) => ports.approveGatewayInvocation(invocation, context, signal, annotations, catalogRevision, consentRevision),
      elicit: (request, invocation, context, signal) => ports.requestUpstreamMcpForm(request, invocation, context, signal),
    });
  }
  const gitDirectoryService =
    options?.gitDirectoryService ??
    new GitDirectoryService({
      gitEnv: codexEnv,
      resolveWorktreeStorage: () =>
        getDesktopSettingsService().resolveWorktreeStorage(),
      resolveWorktreeFolder: () =>
        getDesktopSettingsService().resolveWorktreeFolder(),
    });
  const gitWorkingStateService =
    options?.gitWorkingStateService ??
    new GitWorkingStateService({
      gitEnv: codexEnv,
      resolveRepositoryParent: options?.resolveGitHubRepositoryParent,
    });
  const worktreeArchiveService =
    options?.worktreeArchiveService ??
    new WorktreeArchiveService({
      gitEnv: codexEnv,
      dependencyTrash: process.platform === "darwin"
        ? new ArchiveDependencyTrash(resolveActiveProfilePath("state/archive-dependency-trash"))
        : undefined,
    });
  const worktreeRecoveryService =
    options?.worktreeRecoveryService ??
    new WorktreeRecoveryService({ gitEnv: codexEnv });
  const worktreeContainerService = new WorktreeContainerService({ codexHome, managedRoots: managedMaintenanceRoots });
  const managedReviewCandidateLedger = new ManagedReviewCandidateLedger();
  const managedReviewLedgerRouter = buildManagedReviewLedgerToolRouter(
    managedReviewCandidateLedger,
  );
  const agentToolMcpServer =
    options?.agentToolMcpServer === null
      ? undefined
      : options?.agentToolMcpServer ??
        new AgentToolMcpServer({
          verifyCodexThreadId: true,
          onSetupRefusal: (context, id) => ports.setupProposals?.requester.recordRefusal?.(context, id),
          // Agents that cannot load skills natively are told where each SKILL.md is.
          ...(writesBundledSkills ? { resolveBundledSkillRoot: writeListedSkillRoot } : {}),
          resolveCallContext: (context) =>
            ports.resolveAgentToolMcpCallContext(context, "invoke"),
          resolveCatalogs: async (context, scope) => context.managedReview
            ? [{ id: "managed_review", router: managedReviewLedgerRouter }]
            : context.taskMonitor || (context.threadId && ports.isTaskMonitorThread({ ...context, threadId: context.threadId }))
            ? [
                { id: "thread_orchestration", router: new AgentToolRouter([
                  ...buildPwrAgentTaskMonitorToolDefinitions(async (request) => await ports.handleAgentTaskMonitorRequest(request), "monitor"),
                  buildPwrAgentToolGuideDefinition(),
                ]) },
                { id: "mcp_connections", router: new AgentToolRouter(buildMcpGatewayToolDefinitions(ports.mcpGatewayTools)) },
                { id: "forge", router: new AgentToolRouter(ports.buildTaskMonitorForgeToolDefinitions(ports.resolveForgeToolPolicy())) },
              ]
            : scope ? resolveParentMcpLookup(
              scope, ports.fileOutlineTool, scope === "orientation" ? ports.resolveForgeToolPolicy() : undefined, ports.setupProposals,
            )
            : resolveAgentToolCatalogs({
              appManagementAllowed: true, // Per-actor discovery is checked below for each MCP request.
              routingTools,
              appManagementHandler: ports.appManagementHandler,
              currentTurnInputSource: ports.currentTurnInputSource,
              automationInspectionHandler: ports.automationInspectionHandler,
              setupProposals: ports.setupProposals,
              assignedAgentHandler: ports.assignedAgentHandler,
              workflowHandler: ports.workflowHandler,
              scriptHandler: ports.scriptHandler,
              scriptSdk: ports.scriptSdk,
              federationHandler: ports.federationHandler,
              mcpGatewayTools: ports.mcpGatewayTools,
              mcpConnectionHandler: async (request) =>
                await ports.handleAgentMcpConnectionRequest(request),
              messagingHandler: ports.messagingHandler,
              messagingWorkingUpdatesHandler: ports.messagingWorkingUpdatesHandler,
              taskMonitorHandler: async (request) =>
                await ports.handleAgentTaskMonitorRequest(request),
              promptTemplateOwner: ports.promptTemplateOwner,
              threadInspectionHandler: ports.threadInspectionHandler,
              forgeReadHandler: ports.gatedForgeReadHandler,
              forgePrToolHandler: ports.gatedForgePrToolHandler,
              forgeToolPolicy: ports.resolveForgeToolPolicy(),
              threadOrchestrationHandler: ports.threadOrchestrationHandler,
              tokenMiserStore: (
                context.backend === "codex"
                  ? Boolean(context.tokenMiserEnabled)
                    || ports.resolveAutomaticTokenMiserEnabled(
                      "codex",
                      context.threadId
                        ? await ports.resolveTokenMiserThreadOverride("codex", context.threadId)
                        : undefined,
                    )
                  : ports.resolveAutomaticTokenMiserEnabled(
                      context.backend,
                      context.threadId
                        ? await ports.resolveTokenMiserThreadOverride(context.backend, context.threadId)
                        : undefined,
                    )
              ) ? ports.tokenMiserStore : undefined,
              tokenMiserDirectDelivery: context.backend === "codex"
                && !(ports.resolveTokenMiserEnabledFn() && ports.tokenMiserReducerCapabilityState === "supported"),
              tokenMiserFocused: context.backend === "codex" ? ports.tokenMiserService?.focused : undefined,
              boundedCommandCapture: ["acp:antigravity", "acp:opencode", "claude", "codex"].includes(context.backend) && ports.resolveTokenMiserBoundedCommands()
                ? ports.boundedCommandCapture : undefined,
              starMapHandler: ports.starMapHandler,
              threadTodoHandler: ports.threadTodoHandler,
              fileOutlineTool: ports.fileOutlineTool,
              terminalOutputHandler: ports.terminalOutputHandler,
              knowledgeTools: ports.knowledgeTools,
              embeddingAgentTool: ports.embeddingAgentTool,
              openAIDecisionsHandler: ports.openAIDecisionsHandler,
              factoryHandler: ports.factoryHandler,
              researchHandler: context.backend === "codex" ? ports.advertisedResearchHandler : ports.mcpResearchHandler,
              researchDecisionsReady: await ports.isResearchDecisionsReady(),
              checkoutHandler: ports.checkoutHandler,
              checkoutMode: ports.resourceCheckoutToolMode(context),
            }, {
              taskMonitorRole: "parent",
              antigravityMcpContext: usesManagedAcpConnectionGateway(context.backend) && context.stdioFallback !== true,
            }),
          authorizeToolCall: (params) =>
            ports.authorizeAgentToolMcpCall(params),
          discoverScriptTools: (context, entries) => ports.discoverScriptTools(context, entries),
          onCodexToolResult: (call) => ports.publishNativeVoiceMcpToolCall(call),
          isToolAdvertised: async (name, context) => isAgentToolAdvertisedLocally(name)
            && (name !== "capture_token_miser_command" || !context.threadId
              || ports.boundedCommandsEnabled(await ports.resolveTokenMiserThreadOverride(context.backend, context.threadId)))
            && (name !== "create_monitor_delegation" || !context.threadId
              || await ports.isJobMonitorCreationEnabled({ backend: context.backend, threadId: context.threadId }))
            && (name !== "manage_pwragent" || await ports.canManagePwrAgent(
              ports.resolveAgentToolMcpCallContext(context, "catalog") ?? context, true)),
          resolveToolResultReminder: (context) =>
            ports.takeAcpMonitorJobSuggestion(context),
        });
  pdfToolMcpServer =
    options?.pdfToolMcpServer === null
      ? undefined
      : options?.pdfToolMcpServer ??
        (createsLiveCodexClient
          ? new AgentToolMcpServer({
              resolveCallContext: (context) =>
                ports.resolveAgentToolMcpCallContext(context, "invoke"),
              authorizeToolCall: refuseUnlistedPdfTool,
              isToolAdvertised: isAgentToolAdvertisedLocally,
              resolveCatalogs: () => [
                {
                  // These are messaging-context tools; none of them maps to
                  // a permission today, so naming the category leaves them
                  // ungated while routing any future mapping through RBAC.
                  id: "messaging_context",
                  router: buildPwrAgentMessagingPdfToolRouter(
                    ports.messagingHandler,
                  ),
                },
              ],
            })
          : undefined);
  // Selector rules belong to the profile owner, even when the provider is
  // a replay client. Injected clients without an owner stay storage-free.
  const storage = settingsService || ownerAdmission ? getTurnRoutingStorage() : undefined;
  const routing = options?.turnRouting ?? (storage ? new TurnRoutingService(storage, settingsService,
    async (backend, discoveredOnly) => backend === "codex" && discoveredOnly
      ? buildLaunchpadOptions(backend, await ports.readCodexDefaultModelsOnce("thread-start-defaults"), { allowFallbackModels: false })
      : ports.getBackendLaunchpadOptions(backend, "thread-start-defaults"), resolveCodexFastAllowedFn) : undefined);
  const routingTools: RegistryDependencies["routingTools"] = routing && {
    service: routing,
    factoryAccess: caller => ports.factoryRoutingAccess(caller),
    access: async (caller) => {
      if (!caller.turnId || !ports.isLiveDynamicToolCall(caller.backend, caller)) return undefined;
      const mode = await ports.resolveAgentCallerExecutionMode(caller);
      return await ports.canManagePwrAgent(caller) ? mode : undefined;
    },
  };
  const claudeBackend = new ClaudeBackend({
    onCompactionReleased: (threadId) => threadTurnQueue.scheduleThreadDrain({ backend: "claude", threadId }),
    routedKeyRevision: (id) => {
      const key = routing?.vault?.readApiKeyRecords().find((record) => record.id === id);
      return key && `${key.updatedAt}:${key.valueSha256Prefix}`;
    },
    resolveRoutedKey: async (id) => routing?.vault && await resolveRoutedKey(routing.vault, id, "claude"),
    inspectInstallation: options?.useMachineClaudeDiscovery
      ? inspectClaudeInstallation
      : async () => ({ authStatus: "unknown" }),
    resolveEnv: async () => (await resolveHostSpawnEnvFn?.()) ?? await resolveHostSpawnEnv(),
    // Claude Code loads the bundled skills from a local plugin, for PwrAgent's sessions only.
    ...(writesBundledSkills ? { resolveSkillPlugin: async () => (await materializeBundledSkillSet()).pluginRoot } : {}),
    ...(settingsService
      ? {
          resolveProviderEnvOverlay: async () => await settingsService.resolveProviderEnvOverlay("claude"),
          providerEnvRevision: () => settingsService.providerEnvOverlayRevision("claude"),
          readCustomModels: () => settingsService.readProviderEnvOverlay("claude")?.customModels,
        }
      : {}),
    readContextWindow: () => options?.configStore?.read("models")?.claude?.contextWindow,
    openExternal: async (url) => { await getOwnerHostServices().links.openExternal(url); },
    // A chunk's __dirname is its own folder; this module is bundled into
    // the main entry, beside the worker.
    openSessionReader: (env) => openClaudeSessionReader(env, {
      workerPath: resolveMainEntryPath("claude-session-reader-worker.js", __dirname),
    }),
    emit: async (event) => { await ports.emit(event); },
    onFollowUpTurnStarted: ({ scheduledBy, ...started }) => {
      const turn = { ...started, backend: "claude" as const };
      context.turnState.rememberTurnInputSource(turn, "agent");
      ports.bindSelfStartedTurn(turn, scheduledBy);
    },
    onOwnSessionGone: async (event) => { await ports.archiveOrphanedClaudeThread(event); },
    request: async (request, signal) => await ports.handleServerRequest("claude", request, signal),
    cancelRequest: async (threadId, turnId, requestId) => {
      const key = buildPendingRequestKey({ backend: "claude", threadId, requestId });
      const pending = ports.pendingServerRequests.get(key);
      ports.pendingServerRequests.delete(key);
      pending?.resolve({ decision: "cancel" });
      await ports.emit({ backend: "claude", notification: {
        method: "serverRequest/resolved", params: { threadId, turnId, requestId },
      } });
    },
    resolveReviewContext: async ({ threadId, cwd, pullRequests, readsWorkingTree }) => await ports.resolveReviewContext({
      backend: "claude", cwd, threadId,
      overlay: await ports.overlayStore.getThreadOverlayState({ backend: "claude", threadId }),
      // `/code-review` with no target reviews the checked-out work, so the
      // branch and its attached pull request name the card. One that named
      // pull requests is named by those.
      target: { type: "custom", instructions: "/code-review" },
      // Only a review that named no target read the uncommitted changes.
      ...(readsWorkingTree ? { reviewsWorkingTree: true } : {}),
      ...(pullRequests ? { namedPullRequests: pullRequests } : {}),
    }),
    suggestMonitorJob: async (request) => await ports.suggestClaudeMonitorJob(request),
    readJobMonitorCreationPreference: (threadId) => ports.isJobMonitorCreationEnabled({ backend: "claude", threadId }),
    holdSelfStartedTurn: async (params) => await ports.holdBackendSelfStartedTurn({ ...params, backend: "claude" }),
    recordSubAgents: async (params) => await ports.recordClaudeSubAgents(params),
    ...(automaticCommandTokenMiser
      ? {
          tokenMiser: {
            prepareBashCommand: async (params) =>
              await automaticCommandTokenMiser!.prepareCommand({
                backend: "claude",
                threadId: params.threadId,
                turnId: params.turnId,
                toolUseId: params.toolUseId,
                toolName: "Bash",
                command: params.command,
                runInBackground: params.runInBackground,
              }),
            getOriginalBashCommand: (threadId, toolUseId) =>
              automaticCommandTokenMiser!.getOriginalCommand("claude", threadId, toolUseId),
            confirmBashCompletion: async (params) => {
              await automaticCommandTokenMiser!.confirmToolCompletion({
                backend: "claude",
                threadId: params.threadId,
                toolUseId: params.toolUseId,
                output: params.output,
                rejected: params.rejected,
              });
            },
            discardBashCommand: async (threadId, toolUseId) => {
              await automaticCommandTokenMiser!.confirmToolCompletion({
                backend: "claude",
                threadId,
                toolUseId,
                rejected: true,
              });
            },
            reducePostToolUseOutput: async (params) =>
              await automaticCommandTokenMiser!.reducePostToolUseOutput({
                backend: "claude",
                threadId: params.threadId,
                turnId: params.turnId,
                toolUseId: params.toolUseId,
                toolName: params.toolName,
                commandLabel: params.commandLabel,
                output: params.output,
              }),
          },
        }
      : {}),
    planLimits: planLimits,
    ...options?.claudeBackendOptions,
    assertOwnerAdmission: () => ports.assertThreadOwnership(),
  });
  const runtimePolicy = getOptionalOwnerHostServices()?.runtimePolicy;
  const isAcpAgentEnabled = options?.isAcpAgentEnabled ?? (runtimePolicy || options?.configStore ? (registryId: string) => {
    if (runtimePolicy) {
      return runtimePolicy.enabledBackends.includes(`acp:${registryId}` as AppServerBackendKind);
    }
    const providers = options?.configStore?.read("providers");
    return providers ? acpProviderEnabledFromSnapshot(providers, registryId) : true;
  } : undefined);
  const grokHelperEnabled = () => (isAcpAgentEnabled?.("grok") ?? true)
    && (getOwnerHostServices().runtimePolicy?.enabledBackends.includes("acp:grok") ?? true);
  const acpBackend = new AcpBackendAdapter({
    ...(runtimePolicy ? { runtimePolicy } : {}),
    assertOwnerAdmission: () => ports.assertThreadOwnership(),
    planLimits: planLimits,
    quotaHoldStorage: options?.acpQuotaHoldStorage ?? (isAppStateInitialized() ? createAcpQuotaHoldStorage() : undefined),
    resolveQuotaAccountKey: (backend) => {
      try {
        return usageAccountKey(undefined, resolveUsageAccountGroupsFn()[backend]);
      } catch {
        return undefined;
      }
    },
    onQuotaHoldEntered: (backend) => {
      void threadTurnQueue.holdBackendForQuota(backend).catch((error) => {
        backendRegistryLog.warn("ACP quota hold queue publication failed", { backend, error: String(error) });
      });
    },
    resolveAntigravityUsageAccountKey: () => {
      try {
        return usageAccountKey(undefined, resolveUsageAccountGroupsFn()["acp:antigravity"]);
      } catch {
        return undefined;
      }
    },
    acpAgentStore: options?.acpAgentStore,
    acpRolloutStore: options?.acpRolloutStore,
    acpSessionStore: options?.acpSessionStore,
    recordSubAgents: async (params) => await ports.recordAcpSubAgents(params),
    agentToolMcpServer,
    onGrokWakeReleased: (threadId) => threadTurnQueue.scheduleThreadDrain({ backend: "acp:grok", threadId }),
    onFollowUpTurnStarted: (turn) => {
      // Admission observes the wake even while the preceding terminal is
      // still making its way through this session's notification queue.
      context.turnState.registerTurn(turn);
      context.turnState.rememberTurnInputSource(turn, "agent");
      // ACP does not say which turn left the work running.
      ports.bindSelfStartedTurn(turn);
    },
    onTurnTerminalIngress: (turn) => managedReviewCandidateLedger.retireToolTurn(turn),
    readJobMonitorCreationPreference: (backend, threadId) => ports.isJobMonitorCreationEnabled({ backend, threadId }),
    isTaskMonitorThread: (backend, threadId) => ports.isTaskMonitorThread({ backend, threadId }),
    captureStores: captureStores,
    managedMcpGatewayAvailable: mcpGatewayTools !== undefined,
    createAcpClient: options?.createAcpClient,
    createAcpTransport: options?.createAcpTransport,
    ...(resolveHostSpawnEnvFn ? { resolveBaseEnv: resolveHostSpawnEnvFn } : {}),
    ...(settingsService
      ? {
          resolveProviderEnvOverlay: async (backend: AcpBackendId) => await settingsService.resolveProviderEnvOverlay(backend),
          providerEnvRevision: (backend: AcpBackendId) => settingsService.providerEnvOverlayRevision(backend),
          readCustomModels: (backend: AcpBackendId) => settingsService.readProviderEnvOverlay(backend)?.customModels,
        }
      : {}),
    resolveOpenCodeCatalogSummary: () => {
      const configuredProviders = ports.resolveCodexModelProvidersFn();
      const summary = buildOpenCodeCatalogSummary({
        providers: configuredProviders,
        codexCatalogStates: ports.codexModelProviderCatalog.catalogStatesForProviders(configuredProviders),
        vaultRecords: settingsService?.readApiKeyRecords?.() ?? [],
        readStandaloneState: (baseUrl) =>
          ports.codexModelProviderCatalog.standaloneCatalogState(baseUrl),
      });
      const managed = new Set(configuredProviders.filter((provider) => provider.managedByGateway).map((provider) => provider.id));
      return {
        ...summary,
        unproxiedProviderIds: runtimePolicy
          ? summary.openCodeModelProviders.filter((entry) => !managed.has(entry.id)).map((entry) => entry.id)
          : undefined,
        outpostModels: ports.codexModelProviderCatalog.openCodeOutpostModels(configuredProviders),
      };
    },
    resolveOpenCodeRuntimeConfig: async (context) => await resolveOpenCodeRuntimeConfigWithNotice({
      resolveCodexModelProviders: ports.resolveCodexModelProvidersFn,
      resolveCodexModelProviderKeys: ports.resolveCodexModelProviderKeysFn,
      resolveEligibleOpenCodeVaultEntries: (coveredBaseUrls) =>
        settingsService?.resolveEligibleOpenCodeVaultEntries?.(coveredBaseUrls) ?? Promise.resolve([]),
      resolveCodexProviderGateways: (providers) =>
        settingsService?.resolveCodexProviderGateways?.(providers) ?? Promise.resolve({}),
      catalog: ports.codexModelProviderCatalog,
      emitProviderStatusUpdated: () => ports.emit({
        backend: "acp:opencode",
        notification: { method: "backend/providerStatus/updated", params: { backend: "acp:opencode" } },
      }),
      probeLocalContextWindow: (baseUrl) => probeLocalModelContextWindow(baseUrl),
      ...(runtimePolicy
        ? {
            outpostPolicy: {
              runtimePolicy,
              executionMode: context?.executionMode ?? runtimePolicy.executionModes[0] ?? "default",
            },
          }
        : {}),
    }),
    ...(process.platform !== "win32" && tokenMiserHookBridge
      ? {
          antigravityTokenMiserHook: {
            executablePath: process.execPath,
            hookEntryPath: resolveMainEntryPath("token-miser-hook.js", __dirname),
            bridgeDescriptorPath: tokenMiserHookBridge.bridgeDescriptorPath,
            ensureBridgeStarted: async () => {
              await tokenMiserHookBridge?.start();
            },
          },
          ...(!runtimePolicy
            ? {
                opencodeTokenMiserHook: {
                  bridgeDescriptorPath: tokenMiserHookBridge.bridgeDescriptorPath,
                  ensureBridgeStarted: async () => {
                    await tokenMiserHookBridge?.start();
                  },
                },
              }
            : {}),
        }
      : {}),
    // OpenCode loads the bundled skills from a folder its staged config adds.
    ...(writesBundledSkills
      ? { resolveOpenCodeSkillRoots: async () => [(await materializeBundledSkillSet()).skillRoot] }
      : {}),
    discoverLocalAcpAgents:
      options?.discoverLocalAcpAgents
      ?? (options?.useMachineAcpDiscovery
        ? createLocalAcpAgentDiscovery(
            {
              configStore: options?.configStore ?? getDesktopConfigStore(),
              ...(resolveHostSpawnEnvFn ? { resolveEnv: resolveHostSpawnEnvFn } : {}),
              ...(runtimePolicy ? { runtimePolicy } : {}),
            },
          )
        : noLocalAcpAgentDiscovery),
    isAcpAgentEnabled,
    resolveProviderDependencyFingerprint: options?.configStore
      ? (registryId) =>
          providerProjectionForRegistryId(
            options.configStore!.read("providers"),
            registryId,
          )?.dependencyFingerprint
      : undefined,
    emit: async (event) => {
      ports.rememberAcpAvailableCommands(event);
      if (event.notification.method === "thread/agent/updated") ports.invalidateThreadListCache(event.backend);
      await ports.emit(event);
    },
    handleServerRequest: async (backend, request, signal) =>
      await ports.handleServerRequest(backend, request, signal),
    resolveMcpConnectionServers: async ({ backendId, sessionId }) => {
      if (!sessionId) return undefined;
      const overlay = await ports.overlayStore.getThreadOverlayState({
        backend: backendId,
        threadId: sessionId,
      });
      return await ports.registerAcpMcpConnections(
        overlay?.mcpConnectionIds,
        sessionId,
        backendId,
      );
    },
  });
  initialize.push(() => {
    // A Codex window leaves the summary when it resets; tell listeners, so a
    // surface that refreshes only on events drops the row. Claude and the ACP
    // agents report their own.
    ports.unsubscribers.push(ports.planLimits.subscribe((provider) => {
      if (provider !== "codex" || ports.closed) return;
      void ports.emit({
        backend: "codex",
        notification: { method: "backend/providerStatus/updated", params: { backend: "codex" } },
      }).catch((error) => {
        backendRegistryLog.warn("Codex rate-limit expiry broadcast failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }));
  });
  initialize.push(() => {
    const store = options?.configStore;
    if (!store) return;
    // Claude Code lists other model variants under the other window, so a
    // change re-reads its catalog. Running threads keep the window they have.
    let contextWindow = store.read("models")?.claude?.contextWindow;
    // Saved environment rows change where an agent sends requests, so Claude
    // re-reads its sign-in and catalog. Custom models only republish the
    // catalog. Running sessions pick the environment up between turns.
    let overlays = store.read("models")?.providerEnvOverlays ?? {};
    ports.unsubscribers.push(store.subscribe(["models"], () => {
      const nextOverlays = store.read("models")?.providerEnvOverlays ?? {};
      if (nextOverlays === overlays) return;
      const previousOverlays = overlays;
      overlays = nextOverlays;
      for (const backend of new Set([...Object.keys(previousOverlays), ...Object.keys(nextOverlays)])) {
        const before = previousOverlays[backend];
        const after = nextOverlays[backend];
        const envChanged = JSON.stringify(before?.env ?? []) !== JSON.stringify(after?.env ?? []);
        const modelsChanged = JSON.stringify(before?.customModels ?? []) !== JSON.stringify(after?.customModels ?? []);
        if (!envChanged && !modelsChanged) continue;
        if (backend === "claude") {
          void claudeBackend.providerEnvironmentChanged({ env: envChanged }).catch((error: unknown) => {
            backendRegistryLog.warn("Claude refresh after a Settings environment change failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          });
        } else if (isAcpBackendId(backend)) {
          void ports.emit({
            backend,
            notification: { method: "backend/providerStatus/updated", params: { backend } },
          }).catch((error: unknown) => {
            backendRegistryLog.warn("Could not republish an agent after a Settings environment change", {
              backend, error: error instanceof Error ? error.message : String(error),
            });
          });
        }
      }
    }));
    ports.unsubscribers.push(store.subscribe(["models"], () => {
      const next = store.read("models")?.claude?.contextWindow;
      if (next === contextWindow) return;
      contextWindow = next;
      void claudeBackend.contextWindowChanged().catch((error: unknown) => {
        backendRegistryLog.warn("Claude model catalog refresh after a context window change failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }));
  });
  const providerRuntimeFingerprints = configStore
    ? readProviderRuntimeFingerprints(configStore.read("providers"))
    : undefined;
  initialize.push(() => {
    if (ports.configStore) {
      const codexHooksRequested = () => process.platform !== "win32" && tokenMiserStateDir
        ? resolveTokenMiserBoundedCommands()
          ? "automatic" : resolveTokenMiserEnabledFn() && !resolveManagedTokenMiserActivationRequiredFn()
            ? "postOnly" : "off"
        : "off";
      let lastCodexHooksRequested = codexHooksRequested();
      ports.unsubscribers.push(
        ports.configStore.subscribe(["experimental"], () => {
          ports.tokenMiserDiagnostics?.isEnabled();
          const requested = codexHooksRequested();
          if (requested !== lastCodexHooksRequested) {
            lastCodexHooksRequested = requested;
            // New captures consult the live settings. Keep the owner bridge
            // available for PostToolUse and reducer acknowledgments from
            // commands already running on a draining generation.
            ports.codexRuntimeRestartPending = true;
            void ports.requestCodexRuntimeSwitch().catch((error) => {
              backendRegistryLog.warn("Could not apply the Codex Token Miser setting", {
                error: error instanceof Error ? error.message : String(error),
              });
            });
          }
        }),
      );
  
      ports.unsubscribers.push(
        ports.configStore.subscribe(["providers"], () => {
          void ports.synchronizeProviderRuntimeSelections().catch((error) => {
            backendRegistryLog.warn(
              "provider runtime config invalidation failed",
              {
                error: error instanceof Error ? error.message : String(error),
              },
            );
          });
        }),
      );
    }
  });
  messagingStore = options?.messagingStore;
  messagingArchiveCleaner = options?.messagingArchiveCleaner;
  appManagementHandler = options?.appManagementHandler ?? undefined;
  starMapHandler = options?.starMapHandler ?? undefined;
  const gitWorkspaceHandoffService =
    options?.gitWorkspaceHandoffService ??
    new GitWorkspaceHandoffService({
      gitEnv: codexEnv,
      worktreeArchiveService: worktreeArchiveService,
      resolveWorktreeStorage: () =>
        getDesktopSettingsService().resolveWorktreeStorage(),
      resolveWorktreeFolder: () =>
        getDesktopSettingsService().resolveWorktreeFolder(),
    });
  const resolveAcpHelperWorkspace =
    options?.resolveAcpHelperWorkspace ?? ensureAcpHelperWorkspace;
  const createScratchProjectDirectory =
    options?.createScratchProjectDirectory ?? defaultCreateScratchProjectDirectory;
  createScheduledThreadActionFn = options?.createScheduledThreadAction;
  const codexTitleGenerator: ThreadTitleGenerator | undefined =
    openAiProviderEnabled && codexClient.generateTitle
      ? {
          generateTitle: (params) =>
            ports.codexClient.generateTitle!(params),
        }
      : undefined;
  threadTitleGenerationService =
    options?.threadTitleGenerationService === null
      ? undefined
      : options?.threadTitleGenerationService ??
        (replayClients
          ? createReplayThreadTitleService()
          : new ThreadTitleGenerationService({
              generators: {
                codex: codexTitleGenerator,
              },
              generatorResolver: (backend) => {
                if (!isAcpBackendId(backend)) {
                  return undefined;
                }
                const helperSession =
                  backend === "acp:grok"
                    ? GROK_TITLE_HELPER_SESSION_POLICY
                    : undefined;
                return new AcpThreadTitleGenerator({
                  backend,
                  resolveUsageAccountKey: () => ports.captureUsageAccount(backend),
                  configureHelperSession: async ({
                    client,
                    parentSession,
                    reasoningEffort,
                    session,
                  }) => {
                    const model = parentSession?.acpRuntime?.currentModelId
                      ?? parentSession?.acpRuntime?.configValues?.model
                      ?? session.acpRuntime?.currentModelId
                      ?? session.acpRuntime?.configValues?.model;
                    await ports.applyAcpRuntimeSelection(
                      backend,
                      client,
                      session.sessionId,
                      model ? { currentModelId: model } : undefined,
                      reasoningEffort,
                    );
                  },
                  helperSession,
                  getClient: (acpBackend) =>
                    ports.acpBackend.getClient(acpBackend),
                  getSession: (acpBackend, threadId) =>
                    ports.acpBackend.getSession(acpBackend, threadId),
                  modelRunsLocally: (model) => acpModelMayRunOnLocalProvider({
                    backend,
                    model,
                    providers: ports.resolveCodexModelProvidersFn(),
                    vaultProviders: ports.resolveOpenCodeVaultProvidersFn(),
                  }),
                  localModelFallback: codexTitleGenerator,
                });
              },
            }));
  const threadInspectionSearchService =
    options && "threadSearchService" in options
      ? options.threadSearchService ?? null
      : options?.codexClient || replayClients
        ? null
        : undefined;
  const codexModelProviderCatalog = new CodexModelProviderCatalog({
    resolveProviders: () => ports.resolveCodexModelProvidersFn(),
    resolveKeys: () => ports.resolveCodexModelProviderKeysFn(),
    ...(settingsService
      ? { resolveGateway: async (provider: CodexModelProviderSettings) => await settingsService.resolveCodexProviderGateway?.(provider) }
      : {}),
    verifyPortable: async (provider, key) => {
      const command = settingsService ? (await settingsService.resolveCodexCommand()).command : codexCommand ?? "codex";
      return await verifyPortableProvider(provider, key, command,
        await settingsService?.resolveCodexProviderHeaderEnv?.(provider));
    },
    ...(options?.codexModelProviderFetch ? { fetch: options.codexModelProviderFetch } : {}),
    ...(options?.codexModelProviderNow ? { now: options.codexModelProviderNow } : {}),
  });
  const codexProviderCatalogRetry = new CodexProviderCatalogRetry({
    refresh: () => ports.retryCodexProviderCatalogs(),
    ...(options?.codexProviderCatalogRetryTimer ? { timer: options.codexProviderCatalogRetryTimer } : {}),
  });
  const codexModelClient = codexClient;
  const modelCatalog = new BackendModelCatalog({
    codex: {
      // Codex's own catalog, then every configured provider's models. A
      // provider that cannot be reached must not hide Codex's models.
      listModels: !openAiProviderEnabled || codexModelClient.listModels || Boolean(options?.resolveCodexModelProviders || settingsService)
        ? async (diagnostics) => [
            ...(openAiProviderEnabled ? await codexModelClient.listModels?.(diagnostics) ?? [] : []),
            ...await ports.codexModelProviderCatalog.listModelOptions().catch((error: unknown) => {
              backendRegistryLog.warn("Codex model provider models unavailable", {
                error: error instanceof Error ? error.message : String(error),
              });
              return [];
            }),
          ]
        : undefined,
    },
  });
  const publishCodexProviderModels = (): void => {
    ports.acpBackend.invalidateOpenCodeRuntimeConfig();
    void ports.applyCodexModelProviderConfigChange().catch((error: unknown) => {
      backendRegistryLog.warn("Codex model provider change not published", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };
  initialize.push(() => {
    if (ports.configStore) {
      ports.unsubscribers.push(ports.configStore.subscribeCodexModelProviders(publishCodexProviderModels));
    } else if (typeof settingsService?.onConfigWritten === "function") {
      let providersFingerprint = JSON.stringify(ports.resolveCodexModelProvidersFn());
      ports.unsubscribers.push(settingsService.onConfigWritten(() => {
        const next = JSON.stringify(ports.resolveCodexModelProvidersFn());
        if (next === providersFingerprint) return;
        providersFingerprint = next;
        publishCodexProviderModels();
      }));
    }
  });
  const queuedMessageTitler = new QueuedMessageTitler({
    generate: async (params) =>
      await ports.generateStructuredObject({
        ...params,
        helper: "queued_message_titles",
      }),
    isCurrent: (request) => ports.isQueuedMessageTitleCurrent(request),
    apply: (request, title) => ports.applyQueuedMessageTitle(request, title),
    settle: async (request, settlement) =>
      await ports.recordQueuedMessageTitle(request, settlement),
    log: (message, fields) => backendRegistryLog.info(message, fields),
    ...(options?.queuedMessageTitleSettleMs !== undefined
      ? { settleMs: options.queuedMessageTitleSettleMs }
      : {}),
  });
  const providerConcurrencyAdmissionListeners = new Set<
    (entries: readonly ProviderConcurrencyWaitEntry[]) => void
  >();
  let threadTurnQueue!: ThreadTurnQueue;
  const providerConcurrencyScheduler = new ProviderConcurrencyScheduler({
    initialPolicies: configStore?.read("models").providerAutomationPolicies,
    onAdmitted: (entries) => {
      for (const entry of entries) {
        if (!entry.id.startsWith("pr-auto-dispatch:")) {
          const parsed = parseThreadIdentityKey(entry.threadKey);
          if (parsed) {
            threadTurnQueue.drainAdmittedSlot(parsed);
          } else {
            providerConcurrencyScheduler.releaseSlot(
              entry.provider,
              entry.threadKey,
              "cancelled",
            );
          }
        }
      }
      for (const listener of providerConcurrencyAdmissionListeners) {
        listener(entries);
      }
    },
  });
  threadTurnQueue = new ThreadTurnQueue({
    providerConcurrency: providerConcurrencyScheduler,
    isAdmissionHeld: () => ports.restartGate.phase === "quieting",
    startTurn: async (entry) => await ports.startTurnNow(entry),
    prepareDispatch: (entry) => subAgentMonitorService.prepareTaskMonitorWakeDispatch(entry),
    needsFreshDispatchSlot: (entry) => subAgentMonitorService.taskMonitorDispatchSpendsSlot(entry),
    reviewQueuedDispatch: (entry) => subAgentMonitorService.reviewQueuedTaskMonitorDispatch(entry),
    onDispatchNotSent: (entries) => subAgentMonitorService.releaseUnsentTaskMonitorWakes(entries),
    prepareInput: (entry) => ports.prepareQueuedTurnInput(entry),
    canSteerThread: (entry) => !ports.stoppingRunningTurnsForShutdown
      && !ports.threadHasBlockingWorkspaceMove(entry)
      && !(entry.backend === "codex" && entry.messageOrigin?.kind === "agent" && ports.getPendingRequestForThread(entry))
      && ports.getActiveTurnForThread(entry) !== undefined
      && !ports.isActiveTurnCompacting(entry)
      && ports.findReviewForParentTurn({
        backend: entry.backend,
        parentThreadId: entry.threadId,
      })?.mode !== "native",
    prepareSteer: async (entry) => {
      const active = ports.getActiveTurnForThread(entry);
      if (!active || ports.isActiveTurnCompacting(entry)) return undefined;
      const supportsSteering = entry.backend === "acp:antigravity"
        ? acpBackend.supportsActiveAntigravitySteering(entry.threadId)
        : (await ports.listBackends({ includeUnavailable: true })).backends
          .find((candidate) => candidate.kind === entry.backend)?.capabilities.steerTurn;
      if (!supportsSteering) return undefined;
      // Review ownership or compaction can start while backend discovery is pending.
      if (ports.isActiveTurnCompacting(entry) || ports.findReviewForParentTurn({
        backend: entry.backend,
        parentThreadId: entry.threadId,
      })?.mode === "native") return undefined;
      return async (delivery) => {
        if (ports.getActiveTurnForThread(entry)?.turnId !== active.turnId) return "retry";
        if (ports.isActiveTurnCompacting(entry)) return undefined;
        try {
          const result = await ports.steerTurn({
            backend: delivery.backend,
            threadId: delivery.threadId,
            expectedTurnId: active.turnId,
            requestId: delivery.id,
            input: delivery.input,
            ...(delivery.backend === "claude" && delivery.interruptTurnId === active.turnId
              ? { delivery: "now" as const } : {}),
          }, delivery.messageOrigin);
          return { backend: result.backend, threadId: result.threadId, turnId: result.turnId };
        } catch (error) {
          if (isRetryableQueuedSteerError(error)) {
            const current = ports.getActiveTurnForThread(entry);
            // The release wake may have raced the outstanding RPC and found
            // this dispatch still claimed. Retry only a known non-acceptance.
            if (entry.backend === "codex" && error instanceof CompactTurnSteerDeferred
              && !ports.isActiveTurnCompacting(entry)) return "retry";
            return current?.turnId !== active.turnId ? "retry" : undefined;
          }
          throw error;
        }
      };
    },
    // A turn a quit stopped releases its thread; the next queued turn must
    // not start in its place, so every thread reads as busy from then on.
    isThreadActive: ({ backend, threadId }) =>
      ports.stoppingRunningTurnsForShutdown
      || ports.threadHasActiveTurn(threadId, backend)
      || ports.threadHasBlockingWorkspaceMove({ backend, threadId })
      // Another thread's Git action holds this thread's checkout.
      || ports.threadCheckoutReserved({ backend, threadId })
      // A send waits behind a checkout restore like a queued message.
      || ports.checkoutRestores.has(buildThreadIdentityKey(backend, threadId)),
    hasActiveTurn: ({ backend, threadId }) =>
      context.turnState.hasRegisteredTurnForThread({ backend, threadId }),
    isQuotaHeld: (backend, entry) => isAcpBackendId(backend)
      && acpBackend.quotaHeldUntil(backend, entry.threadId, entry.model) !== undefined,
    isDispatchHeld: (entry) => restartGateHolds(ports.restartGate, {
      ...(entry.restartContinuation && entry.id ? { restartEntryId: entry.id } : {}),
    }, Date.now()),
    onDispatchAvailable: (thread) => {
      if (context.lifecycle.closed || ports.stoppingRunningTurnsForShutdown) return;
      managedReviewService.scheduleDrainDeferredReviewStarts(thread);
    },
    onLifecycle: async (event) => await ports.emitTurnQueueLifecycle(event),
  });
  initialize.push(() => {
    ports.restoreProjectHeldWakeups();
  });
  initialize.push(() => {
    ports.restoreRestartContinuations();
  });
  initialize.push(() => {
    setProviderConcurrencyStatusResolver((provider) =>
      providerConcurrencyScheduler.statusForProvider(provider),
    );
    ports.unsubscribers.push(() => {
      setProviderConcurrencyStatusResolver(undefined);
    });
    ports.unsubscribers.push(
      context.turnState.onTurnRegistered((turn) => {
        providerConcurrencyScheduler.markInFlight(
          turn.backend,
          buildThreadIdentityKey(turn.backend, turn.threadId),
        );
        managedReviewService.rebindDeferredReviewStartsForStartedTurn(turn);
        if (turn.backend === "codex") threadTurnQueue.scheduleThreadDrain(turn);
      }),
    );
    ports.unsubscribers.push(
      context.turnState.onStartReservationReleased((threadId) => {
        if (context.lifecycle.closed || ports.stoppingRunningTurnsForShutdown) return;
        managedReviewService.scheduleDrainDeferredReviewStarts({ backend: "codex", threadId });
      }),
    );
    ports.unsubscribers.push(
      context.turnState.onTurnUnregistered((key) => {
        const parsed = parseActiveTurnKey(key);
        if (!parsed) return;
        if (
          !context.turnState.hasRegisteredTurnForThread({
            backend: parsed.backend,
            threadId: parsed.threadId,
          })
        ) {
          providerConcurrencyScheduler.releaseSlot(
            parsed.backend,
            buildThreadIdentityKey(parsed.backend, parsed.threadId),
            "completed",
          );
        }
      }),
    );
    if (!configStore) return;
    let previous = configStore.read("models").usageAccountGroups ?? {};
    ports.unsubscribers.push(configStore.subscribe(["models"], () => {
      const modelsConfig = configStore.read("models");
      providerConcurrencyScheduler.syncCaps(
        modelsConfig.providerAutomationPolicies,
      );
      const current = modelsConfig.usageAccountGroups ?? {};
      for (const backend of new Set([...Object.keys(previous), ...Object.keys(current)])) {
        if (!isAcpBackendId(backend) || previous[backend] === current[backend]) continue;
        acpBackend.refreshQuotaAccount(backend, usageAccountKey(undefined, previous[backend]));
      }
      previous = current;
    }));
  });

  const isCodexBootstrapDeferredFn =
    options?.isCodexBootstrapDeferred ??
    (() => {
      try {
        return ONBOARDING_CODEX_GATE_ENABLED
          && !getDesktopConfigStore().read("onboarding").completed;
      } catch (error) {
        // The settings singleton can only throw if app-state init
        // never ran. That should not be reachable in production —
        // `initializeAppState()` runs before any IPC handler that
        // reaches the registry. If it does happen, default to "gate
        // off" so we fall back to the historical behavior (Codex
        // prewarm runs) rather than presenting an empty sidebar that
        // the operator has no way to unstick. Surface the failure
        // loudly so the underlying init bug is fixable.
        backendRegistryLog.warn(
          "isCodexBootstrapDeferred fell back to false; settings service unavailable",
          {
            error: error instanceof Error ? error.message : String(error),
          },
        );
        return false;
      }
    });
  const isBootstrapModeFn =
    options?.isBootstrapMode ?? (() => getAppStateMode() === "bootstrap");
  const maintenanceHandler = options?.handlers?.threadMaintenanceToolHandler;
  const threadMaintenanceToolScans = maintenanceHandler ? new ThreadMaintenanceToolScans({
    scan: async (request) => await maintenanceHandler.scan(request),
    getScan: (scanId) => maintenanceHandler.getScan(scanId),
  }) : undefined;
  // Optional store methods are read on each access, as the registry's own
  // `this.overlayStore.method?.(...)` reads were, never captured once here.
  const context: RegistryContext = {
    turnState: new RegistryTurnState(),
    stores: {
      threads: {
        getThreadOverlayState: (...args) => overlayStore.getThreadOverlayState(...args),
        getThreadOverlayStates: (...args) => overlayStore.getThreadOverlayStates(...args),
        get getThreadListingOverlayStates() { return overlayStore.getThreadListingOverlayStates?.bind(overlayStore); },
        get getThreadMetadata() { return overlayStore.getThreadMetadata?.bind(overlayStore); },
        get updateThreadMetadata() { return overlayStore.updateThreadMetadata?.bind(overlayStore); },
        setThreadMcpConnectionIds: (...args) => overlayStore.setThreadMcpConnectionIds(...args),
        setThreadModelSettings: (...args) => overlayStore.setThreadModelSettings(...args),
        get setThreadForkOrigin() { return overlayStore.setThreadForkOrigin?.bind(overlayStore); },
        // The coordinator tests for setThreadParent before calling it, as the
        // registry did; a getter keeps a missing method missing.
        get setThreadParent() { return overlayStore.setThreadParent?.bind(overlayStore); },
        setThreadHandoffOrigin: (...args) => overlayStore.setThreadHandoffOrigin(...args),
        // The workspace service tests for updateSubthreadOrder before calling
        // it, as the registry did; a getter keeps a missing method missing.
        get updateSubthreadOrder() { return overlayStore.updateSubthreadOrder?.bind(overlayStore); },
        get appendLaunchedThread() { return overlayStore.appendLaunchedThread?.bind(overlayStore); },
        setThreadScheduledStart: (...args) => overlayStore.setThreadScheduledStart(...args),
        setTurnFailureCodexInvalidIdRecovery: (...args) => overlayStore.setTurnFailureCodexInvalidIdRecovery(...args),
      },
      usage: {
        // The store requires upsertThreadUsageLine and readThreadPricing, but
        // their callers test for each before calling it. A getter keeps a
        // missing method missing, as the store's own did.
        get upsertThreadUsageLine() { return overlayStore.upsertThreadUsageLine?.bind(overlayStore); },
        get upsertThreadUsageLines() { return overlayStore.upsertThreadUsageLines?.bind(overlayStore); },
        get readThreadPricing() { return overlayStore.readThreadPricing?.bind(overlayStore); },
        get completeThreadUsageTurn() { return overlayStore.completeThreadUsageTurn?.bind(overlayStore); },
        get completeThreadUsageTurns() { return overlayStore.completeThreadUsageTurns?.bind(overlayStore); },
        get readThreadUsageActivities() { return overlayStore.readThreadUsageActivities?.bind(overlayStore); },
        get readThreadUsageActivityForTurn() { return overlayStore.readThreadUsageActivityForTurn?.bind(overlayStore); },
        get readThreadTurnUsageLines() { return overlayStore.readThreadTurnUsageLines?.bind(overlayStore); },
        get readThreadLatestCumulativeUsage() { return overlayStore.readThreadLatestCumulativeUsage?.bind(overlayStore); },
        get readPricingHistoryRevision() { return overlayStore.readPricingHistoryRevision?.bind(overlayStore); },
        get readThreadSpendMicros() { return overlayStore.readThreadSpendMicros?.bind(overlayStore); },
        get listThreadCompactions() { return overlayStore.listThreadCompactions?.bind(overlayStore); },
        get readLatestThreadCompactionAt() { return overlayStore.readLatestThreadCompactionAt?.bind(overlayStore); },
        get readThreadContextWindow() { return overlayStore.readThreadContextWindow?.bind(overlayStore); },
        get recordThreadCompaction() { return overlayStore.recordThreadCompaction?.bind(overlayStore); },
        get readLatestThreadUsageModel() { return overlayStore.readLatestThreadUsageModel?.bind(overlayStore); },
        readThreadTokenMiserGateTotals: (...args) => overlayStore.readThreadTokenMiserGateTotals(...args),
        get readThreadUsageSettings() { return overlayStore.readThreadUsageSettings?.bind(overlayStore); },
        get readThreadUsageTurnTimeRepairCandidates() { return overlayStore.readThreadUsageTurnTimeRepairCandidates?.bind(overlayStore); },
        get readTokenMiserGatePricingLines() { return overlayStore.readTokenMiserGatePricingLines?.bind(overlayStore); },
        get repairThreadUsageTurnTimes() { return overlayStore.repairThreadUsageTurnTimes?.bind(overlayStore); },
        get repairUnfinishedThreadUsageTurns() { return overlayStore.repairUnfinishedThreadUsageTurns?.bind(overlayStore); },
      },
      subAgents: {
        get upsertThreadSubAgents() { return overlayStore.upsertThreadSubAgents?.bind(overlayStore); },
        get reconcileOrphanedThreadSubAgents() { return overlayStore.reconcileOrphanedThreadSubAgents?.bind(overlayStore); },
        get moveLegacyThreadSubAgents() { return overlayStore.moveLegacyThreadSubAgents?.bind(overlayStore); },
        getThreadSubAgent: (...args) => overlayStore.getThreadSubAgent(...args),
        getThreadSubAgents: (...args) => overlayStore.getThreadSubAgents(...args),
        listThreadSubAgents: (...args) => overlayStore.listThreadSubAgents(...args),
        listThreadSubAgentsByMonitorIdPrefix: (...args) => overlayStore.listThreadSubAgentsByMonitorIdPrefix(...args),
        upsertThreadSubAgent: (...args) => overlayStore.upsertThreadSubAgent(...args),
        listActiveThreadSubAgents: (...args) => overlayStore.listActiveThreadSubAgents(...args),
        get listEndedThreadTaskMonitors() { return overlayStore.listEndedThreadTaskMonitors?.bind(overlayStore); },
        listArchiveActiveSubAgentThreadIds: (...args) => overlayStore.listArchiveActiveSubAgentThreadIds(...args),
      },
      workspaces: {
        get readThreadGitWorkingStateCache() { return overlayStore.readThreadGitWorkingStateCache?.bind(overlayStore); },
        get writeThreadGitWorkingStateCacheEntry() { return overlayStore.writeThreadGitWorkingStateCacheEntry?.bind(overlayStore); },
        get acknowledgeThreadEnvironmentFailure() { return overlayStore.acknowledgeThreadEnvironmentFailure?.bind(overlayStore); },
        get setThreadCodexEnvironmentRuntime() { return overlayStore.setThreadCodexEnvironmentRuntime?.bind(overlayStore); },
        listDirectoryLaunchpads: (...args) => overlayStore.listDirectoryLaunchpads(...args),
        // The directory service tests for each live-output method before
        // calling it, as the registry did; a getter keeps a missing one missing.
        get dropThreadCodexEnvironmentActionLiveOutput() { return overlayStore.dropThreadCodexEnvironmentActionLiveOutput?.bind(overlayStore); },
        get flushThreadCodexEnvironmentActionLiveOutputs() { return overlayStore.flushThreadCodexEnvironmentActionLiveOutputs?.bind(overlayStore); },
        get setThreadCodexEnvironmentActionLiveOutput() { return overlayStore.setThreadCodexEnvironmentActionLiveOutput?.bind(overlayStore); },
      },
      toolAccounting: {
        // The ledger tests for readThreadToolAccounting before calling it, as
        // the registry did; a getter keeps a missing method missing.
        get readThreadToolAccounting() { return overlayStore.readThreadToolAccounting?.bind(overlayStore); },
        get readTokenMiserLegacyReplayCounts() { return overlayStore.readTokenMiserLegacyReplayCounts?.bind(overlayStore); },
        get observeToolCompletion() { return overlayStore.observeToolCompletion?.bind(overlayStore); },
        get finishToolTurn() { return overlayStore.finishToolTurn?.bind(overlayStore); },
        get persistThreadToolInvocationBoundary() { return overlayStore.persistThreadToolInvocationBoundary?.bind(overlayStore); },
        get markThreadToolInvocationsNoisy() { return overlayStore.markThreadToolInvocationsNoisy?.bind(overlayStore); },
        get setThreadSpendAlertPending() { return overlayStore.setThreadSpendAlertPending?.bind(overlayStore); },
        claimMonitorJobSuggestion: (...args) => overlayStore.claimMonitorJobSuggestion(...args),
        get markThreadToolInvocationNoisy() { return overlayStore.markThreadToolInvocationNoisy?.bind(overlayStore); },
        get upsertThreadToolInvocation() { return overlayStore.upsertThreadToolInvocation?.bind(overlayStore); },
        get upsertThreadToolInvocations() { return overlayStore.upsertThreadToolInvocations?.bind(overlayStore); },
        get upsertThreadToolInvocationAlert() { return overlayStore.upsertThreadToolInvocationAlert?.bind(overlayStore); },
      },
      pullRequests: {
        addThreadPullRequestReference: (...args) => overlayStore.addThreadPullRequestReference(...args),
        listActiveThreadPrStatusWatches: (...args) => overlayStore.listActiveThreadPrStatusWatches(...args),
        listAllActivePrStatusWatches: (...args) => overlayStore.listAllActivePrStatusWatches(...args),
        readPrStatusCache: (...args) => overlayStore.readPrStatusCache(...args),
      },
      reviews: {
        upsertManagedReviewEntry: (...args) => overlayStore.upsertManagedReviewEntry(...args),
        readAgentReviewBudget: (...args) => overlayStore.readAgentReviewBudget(...args),
        claimAgentReview: (...args) => overlayStore.claimAgentReview(...args),
        rearmAgentReviews: (...args) => overlayStore.rearmAgentReviews(...args),
        recordAgentReviewRepair: (...args) => overlayStore.recordAgentReviewRepair(...args),
      },
      archive: {
        setThreadArchiveTombstone: (...args) => overlayStore.setThreadArchiveTombstone(...args),
        setThreadKeepCheckoutAwake: (...args) => overlayStore.setThreadKeepCheckoutAwake(...args),
        upsertWorktreeSnapshot: (...args) => overlayStore.upsertWorktreeSnapshot(...args),
        get upsertWorktreeSnapshots() { return overlayStore.upsertWorktreeSnapshots?.bind(overlayStore); },
        get forgetThreadArchiveStates() { return overlayStore.forgetThreadArchiveStates?.bind(overlayStore); },
        get getArchiveCleanupOverlayStates() { return overlayStore.getArchiveCleanupOverlayStates?.bind(overlayStore); },
        get listFinishedMonitorWorkerThreadKeys() { return overlayStore.listFinishedMonitorWorkerThreadKeys?.bind(overlayStore); },
        get listThreadArchiveStates() { return overlayStore.listThreadArchiveStates?.bind(overlayStore); },
        get listThreadArchiveStatesFor() { return overlayStore.listThreadArchiveStatesFor?.bind(overlayStore); },
        get observeArchivedThreads() { return overlayStore.observeArchivedThreads?.bind(overlayStore); },
        get readArchiveCleanupChangeToken() { return overlayStore.readArchiveCleanupChangeToken?.bind(overlayStore); },
      },
      messaging: {
        appendMessagingBindingTransition: (...args) => overlayStore.appendMessagingBindingTransition(...args),
      },
      launchpads: {
        getDirectoryLaunchpad: (...args) => overlayStore.getDirectoryLaunchpad(...args),
        getLaunchpadDefaults: (...args) => overlayStore.getLaunchpadDefaults(...args),
        mutateDirectoryLaunchpad: (...args) => overlayStore.mutateDirectoryLaunchpad(...args),
        resetDirectoryLaunchpad: (...args) => overlayStore.resetDirectoryLaunchpad(...args),
        setLaunchpadDefaults: (...args) => overlayStore.setLaunchpadDefaults(...args),
        // The directory service tests for it before calling it, as the
        // registry did; a getter keeps a missing method missing.
        get adoptLegacyRemoteDirectoryLaunchpad() { return overlayStore.adoptLegacyRemoteDirectoryLaunchpad?.bind(overlayStore); },
        get rememberLaunchpadStickyState() { return overlayStore.rememberLaunchpadStickyState?.bind(overlayStore); },
      },
      directories: {
        addLinkedDirectory: (...args) => overlayStore.addLinkedDirectory(...args),
        removeLinkedDirectory: (...args) => overlayStore.removeLinkedDirectory(...args),
        replaceWorkspaceLinkedDirectory: (...args) => overlayStore.replaceWorkspaceLinkedDirectory(...args),
        // The directory service tests for it before calling it, as the
        // registry did; a getter keeps a missing method missing.
        get setThreadWorktreeRegistration() { return overlayStore.setThreadWorktreeRegistration?.bind(overlayStore); },
      },
    },
    providers: { codex: codexClient, claude: claudeBackend, acp: acpBackend },
    lifecycle: { get closed() { return ports.closed; } },
    emit: (event) => ports.emit(event),
  };

  const handlers: RegistryDependencies["handlers"] = {
    messagingArchiveCleaner,
    appManagementHandler,
    starMapHandler,
    createScheduledThreadActionFn,
    ...options?.handlers,
  };
  // The registry's construction ports are each module's host, bound once the registry connects them.
  const forgeToolBridge = new ForgeToolBridge(context, handlers, () => ports);
  const threadInspectionTools = new ThreadInspectionTools(context, handlers, {
    forgeToolBridge,
    threadInspectionSearchService,
    threadMaintenanceToolScans,
  }, () => ports);
  const threadMcpConnections = new ThreadMcpConnections(context, { forgeToolBridge }, () => ports);
  const threadModelSettings = new ThreadModelSettings(overlayStore, codexClient, acpBackend, {
    resolveProviderModelDefaultsFn,
    resolveProviderThreadModelMigrationsFn,
    resolveCodexModelProvidersFn,
  }, context.emit, () => ports);
  const acpSessionRuntimeOptions = new AcpSessionRuntimeOptions(acpBackend, overlayStore, context.emit, () => ports);
  const headlessAutomation = new HeadlessAutomationTurns(context, threadMcpConnections, mcpGatewayTools, () => ports, routing, claudeBackend);
  const managedReviewService = new ManagedReviewService(
    context,
    () => ports,
    managedReviewCandidateLedger,
  );
  const subAgentMonitorService = new SubAgentMonitorService(context, {
    routing,
    forgeToolBridge,
    managedReviewService,
    threadMcpConnections,
    taskMonitorWakeStore: options?.taskMonitorWakeStore ?? (isAppStateInitialized() ? createTaskMonitorWakeStorage() : undefined),
  }, () => ports);
  // A worker's link can arrive after it asked; move what it asked to its owner.
  initialize.push(() => {
    ports.unsubscribers.push(subAgentMonitorService.onCodexNativeSubAgentLinked((threadId) => {
      void ports.rerouteCodexNativeSubAgentRequests(threadId).catch((error: unknown) => {
        backendRegistryLog.warn("Codex sub-agent requests could not move to their visible thread", {
          error: error instanceof Error ? error.message : String(error),
          threadId,
        });
      });
    }));
  });
  const threadUsageLedger = new ThreadUsageLedger(context, {
    managedReviewService,
    subAgentMonitorService,
  }, () => ports);
  const threadArchiveCoordinator = new ThreadArchiveCoordinator(context, {
    managedMaintenanceRoots,
    readThreadArchivePolicy,
    readCheckoutHibernationPolicy,
    disableAutomaticCheckoutHibernation: getOwnerHostServices().disableAutomaticCheckoutHibernation,
    archiveCleanupCheckpointStore,
    worktreeContainerService,
    codexHome,
  }, handlers, () => ports);
  const threadWorkspaceService = new ThreadWorkspaceService(context, {
    threadArchiveCoordinator,
    gitWorkspaceHandoffService,
  }, () => ports);
  const threadDirectoryService = new ThreadDirectoryService(context, {
    threadArchiveCoordinator,
    threadWorkspaceService,
    threadInspectionTools,
    threadMcpConnections,
    codexEnvironmentCommandRunner,
    codexEnvironmentHydrationStore,
  }, () => ports);

  const codexRuntimeSupervisor = new CodexRuntimeSupervisor(context, {
    threadArchiveCoordinator,
    threadWorkspaceService,
    resolveCodexAppServerRecycleSettingsFn,
    codexThreadIdleUnsubscribeMs,
    markManagedCodexRuntimeSwitchCompleteFn,
  }, () => ports);

  const reviewObservers = managedReviewService.turnEventObservers();
  const monitorObservers = subAgentMonitorService.turnEventObservers();
  const usageObservers = threadUsageLedger.turnEventObservers();
  const runtimeObservers = codexRuntimeSupervisor.turnEventObservers();
  // Thread-State Update Bus (apps/desktop/docs/thread-state-update-bus.md):
  // persist before fan-out;
  // executionMode/updated precedes executionMode/queueCleared on application.
  // Preserve domain interleaving: review forwarding precedes attribution;
  // terminal usage is durable before review/activity cleanup; review and
  // workspace waiters see retired activity before queued modes and turns run.
  // Idle review suppression and premature request resolution consume the
  // delivery. Accounting finishes before notifications and listener fan-out;
  // the usage barrier is released before a listener can close the owner.
  // This order is per delivery. Provider notifications remain concurrent.
  const observers: TurnEventObserver[] = [
    reviewObservers.forwarding,
    { name: "message-context", onEvent: (delivery) => ports.observeTurnMessageContext(delivery) },
    reviewObservers.output,
    monitorObservers.activity,
    threadDirectoryService.turnEventObserver(),
    { name: "thread-state", onEvent: (delivery) => ports.observeTurnThreadState(delivery) },
    { name: "turn-started", onTurnStarted: (delivery) => ports.observeTurnStarted(delivery) },
    usageObservers.barrier,
    threadMcpConnections.turnEventObserver(),
    { name: "terminal-requests", onTurnTerminal: (delivery) => ports.observeTurnTerminalRequests(delivery) },
    forgeToolBridge.turnEventObserver(),
    usageObservers.terminal,
    { name: "terminal-resources", onTurnTerminal: (delivery) => ports.observeTurnTerminalResources(delivery) },
    reviewObservers.terminal,
    { name: "terminal-activity", onTurnTerminal: (delivery) => ports.observeTurnTerminalActivity(delivery) },
    reviewObservers.boundary,
    { ...threadWorkspaceService.turnEventObserver(), onStatusChanged: undefined },
    { name: "terminal-modes", onTurnTerminal: (delivery) => ports.observeTurnTerminalModes(delivery) },
    runtimeObservers.terminal,
    { name: "terminal-queue", onTurnTerminal: (delivery) => ports.observeTurnTerminalQueue(delivery) },
    { name: "turn-failure", onTurnTerminal: (delivery) => ports.observeTurnFailure(delivery) },
    monitorObservers.terminal,
    { name: "turn-status", onStatusChanged: (delivery) => ports.observeTurnStatus(delivery) },
    // Status workspace draining follows status cleanup, while terminal draining
    // above precedes mode flushing. Both are the same workspace owner's hooks.
    { ...threadWorkspaceService.turnEventObserver(), name: "workspace-status", onTurnTerminal: undefined },
    { name: "status-queue", onStatusChanged: (delivery) => ports.observeTurnStatusQueue(delivery) },
    { name: "request-resolution", onEvent: (delivery) => ports.observeTurnRequestResolution(delivery) },
    runtimeObservers.settled,
    usageObservers.accounting,
    monitorObservers.accounting,
    { name: "turn-notifications", onEvent: (delivery) => ports.observeTurnNotifications(delivery) },
    usageObservers.finish,
    reviewObservers.metadata,
    { name: "turn-listeners", onEvent: (delivery) => ports.observeTurnListeners(delivery) },
  ];
  const turnEventObservers = new TurnEventObservers(observers);

  const registry = new DesktopBackendRegistry({
    routingTools,
    context,
    turnEventObservers,
    forgeToolBridge,
    threadInspectionTools,
    threadMcpConnections,
    headlessAutomation,
    acpSessionRuntimeOptions,
    threadModelSettings,
    managedReviewService,
    subAgentMonitorService,
    threadUsageLedger,
    threadArchiveCoordinator,
    threadWorkspaceService,
    threadDirectoryService,
    codexRuntimeSupervisor,
    handlers,
    ownerAdmission,
    configStore,
    runtimeInstanceId,
    projectHeldWakeupStore,
    restartContinuationStore,
    restartDispatchPlanOptions,
    registrySessionId,
    runningTurnShutdownStopTimeoutMs,
    resolveLiveProfileRuntimeInstanceIdsFn,
    mcpConnectionService,
    providerThreadSnapshotStore,
    retainedOwnerThreadStorage,
    codexProtocolCaptureSession,
    correspondenceStore,
    pendingEnvironmentLaunchStore,
    resolveCodexDefaultModeRequestUserInputFn,
    resolveCodexAgentToolsMcpFn,
    codexAgentToolsNativeIpc,
    resolveDefaultPrAutoDispatchEnabledFn,
    resolveProviderModelDefaultsFn,
    resolveHelperModelSettingsFn,
    resolveTaskMonitorModelsFn,
    resolvePassSetupVariablesToAgentsFn,
    resolveUsageAccountGroupsFn,
    resolveProviderThreadModelMigrationsFn,
    resolveCodexLocalModelIdsFn,
    resolveCodexModelProvidersFn,
    resolveOpenCodeVaultProvidersFn,
    resolveCodexModelProviderKeysFn,
    resolveCodexFastAllowedFn,
    resolvePdfAnalysisEnabledFn,
    acpSessionIdleCloseMs,
    resolveTokenMiserBoundedCommands,
    resolveBoundedCommandHelper: (caller) => {
      try {
        const origin = caller.backend;
        if (
          origin !== "codex"
          && origin !== "claude"
          && origin !== "acp:antigravity"
          && origin !== "acp:opencode"
        ) return;
        return boundedCommandHelper(settingsService ?? getDesktopSettingsService(), codexClient, async (usage, helperBackend) => {
          if (caller.turnId) await threadUsageLedger.recordTokenMiserHelperInference({
            threadId: caller.threadId, turnId: caller.turnId, inferenceId: randomUUID(), usage,
          }, caller.backend, helperBackend);
        }, {
          origin, threadId: caller.threadId,
          decisions: { profileId: resolveActiveProfileName(), recordUsage: recordBoundedCommandDecisionsUsage },
          grokEnabled: grokHelperEnabled,
          grok: { generateStructuredObject: async (request) => {
            const accountKey = await ports.captureUsageAccount("acp:grok");
            const result = await generateAcpStructuredObject({
              ...request, backend: "acp:grok", cwd: await resolveAcpHelperWorkspace(),
              system: request.system ?? "",
              turnTimeoutMs: request.turnTimeoutMs ?? BOUNDED_HELPER_TIMEOUT_MS,
              maxOutputChars: 2_400,
              run: (prompt) => acpBackend.runEphemeralPrompt("acp:grok", { ...prompt, allowPrompt: grokHelperEnabled }),
            });
            return { ...result, accountKey };
          } },
          claude: { generateStructuredObject: async (request) => {
            const accountKey = await ports.captureUsageAccount("claude");
            const result = await claudeBackend.summarizeCapture(request, await resolveAcpHelperWorkspace());
            return { ...result, accountKey };
          } },
        });
      } catch (error) {
        backendRegistryLog.warn("Token Miser bounded command helper resolution failed", {
          backend: caller.backend,
          threadId: caller.threadId,
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      }
    },
    flushBoundedCommandDecisionsUsageFn,
    closeBoundedCommandDecisionsUsageFn,
    resolveTokenMiserEnabledFn,
    resolveTokenMiserDefaultEnabledFn,
    resolveTokenMiserPollingReviewsEnabledFn,
    resolveManagedTokenMiserActivationRequiredFn,
    resolveCodexDiscoveryPendingFn,
    resolveToolOutputAlertPolicyFn,
    resolveSpendAlertPolicyFn,
    spendAlertPolicy,
    toolOutputAlertPolicy,
    resolveCodexRuntimeCommandFn,
    resolveTokenMiserCodexRuntimeFn,
    codexEnvironmentCommandEnv,
    resolveCodexEnvironmentCommandEnv: resolveHostSpawnEnvFn,
    localFilePrivateStorageRoots,
    codexClient,
    tokenMiserDiagnostics,
    tokenMiserStore,
    tokenMiserService: tokenMiserServiceValue,
    automaticCommandTokenMiser,
    tokenMiserHookBridge,
    tokenMiserCodeModeReducerDescriptorPath,
    tokenMiserStateDir,
    acpWorktreeRepositoryResolver,
    acpAvailableCommandsStore,
    acpAvailableCommandProbeBudgetMs,
    overlayStore,
    mcpGatewayTools,
    gitDirectoryService,
    gitWorkingStateService,
    worktreeArchiveService,
    worktreeRecoveryService,
    pdfToolMcpServer,
    agentToolMcpServer,
    claudeBackend,
    acpBackend,
    providerRuntimeFingerprints,
    messagingStore,
    messagingArchiveCleaner,
    appManagementHandler,
    starMapHandler,
    resolveAcpHelperWorkspace,
    createScratchProjectDirectory,
    createScheduledThreadActionFn,
    threadTitleGenerationService,
    codexModelProviderCatalog,
    codexProviderCatalogRetry,
    modelCatalog,
    queuedMessageTitler,
    threadTurnQueue,
    providerConcurrencyScheduler,
    providerConcurrencyAdmissionListeners,
    isCodexBootstrapDeferredFn,
    isBootstrapModeFn,
    planLimits,
    captureStores,
  }, (connected) => {
    ports = connected;
    for (const run of initialize) run();
  });
  registryModulesByRegistry.set(registry, {
    planLimits,
    turnEventObservers,
    turnState: context.turnState,
    forgeToolBridge,
    threadInspectionTools,
    threadMcpConnections,
    headlessAutomation,
    acpSessionRuntimeOptions,
    threadModelSettings,
    managedReviewService,
    subAgentMonitorService,
    threadUsageLedger,
    threadArchiveCoordinator,
    threadWorkspaceService,
    threadDirectoryService,
    codexRuntimeSupervisor,
  });
  return registry;
}

export async function resolveOpenCodeRuntimeConfigWithNotice(params: {
  resolveCodexModelProviders: () => readonly CodexModelProviderSettings[];
  resolveCodexModelProviderKeys: () => Promise<Record<string, string>>;
  resolveEligibleOpenCodeVaultEntries?: (coveredBaseUrls: readonly string[]) => Promise<readonly OpenCodeVaultProviderInput[]>;
  /** Gateway headers and query parameters by provider id, values resolved. */
  resolveCodexProviderGateways?: (
    providers: readonly CodexModelProviderSettings[],
  ) => Promise<Record<string, CodexProviderGatewayRequest>>;
  catalog: Pick<
    CodexModelProviderCatalog,
    "catalogStatesForProviders" | "resolveRuntimeProvider" | "standaloneCatalogState" | "discoverStandaloneEndpointModels"
  >;
  emitProviderStatusUpdated: () => Promise<unknown>;
  /** Reads the context size a local server serves; undefined when it cannot say. */
  probeLocalContextWindow?: (baseUrl: string) => Promise<number | undefined>;
  /** Outpost host policy and execution mode enforced in staged `opencode.json`. */
  outpostPolicy?: OpenCodeOutpostPolicyInput;
}): Promise<OpenCodeRuntimeConfig | undefined> {
  const configuredProviders = params.resolveCodexModelProviders();
  const openCodeProviders = filterProvidersForHarness(configuredProviders, "opencode");
  const codexOnlyProviders = configuredProviders.filter((provider) => !providerRunsOnHarness(provider, "opencode"));
  const coveredBaseUrls = openCodeProviders.map((provider) => provider.baseUrl);
  const rawVaultEntriesRead = params.resolveEligibleOpenCodeVaultEntries?.(coveredBaseUrls).catch(() => [])
    ?? Promise.resolve([]);
  const [providerKeys, rawVaultEntries, providerWindows, vaultWindows, gateways] = await Promise.all([
    params.resolveCodexModelProviderKeys().catch((): Record<string, string> => ({})),
    rawVaultEntriesRead,
    probeLocalContextWindows(openCodeProviders, params.probeLocalContextWindow),
    rawVaultEntriesRead.then((entries) => probeLocalVaultContextWindows(entries, params.probeLocalContextWindow)),
    params.resolveCodexProviderGateways?.(openCodeProviders)
      .catch((): Record<string, CodexProviderGatewayRequest> => ({})) ?? Promise.resolve({}),
  ]);
  // Vault ids never repeat a configured provider's id.
  const localContextWindows = { ...providerWindows, ...vaultWindows };
  const beforeOpenCodeStates = params.catalog.catalogStatesForProviders(openCodeProviders);
  const resolvedOpenCodeProviders = await Promise.all(
    openCodeProviders.map((provider) =>
      params.catalog
        .resolveRuntimeProvider(provider, providerKeys)
        .catch(() => provider),
    ),
  );
  const afterOpenCodeStates = params.catalog.catalogStatesForProviders(openCodeProviders);
  const openCodeProviderStateChanged = didCatalogStatesChange(beforeOpenCodeStates, afterOpenCodeStates);
  const providers = [...resolvedOpenCodeProviders, ...codexOnlyProviders];
  let standaloneStateChanged = false;
  const vaultEntries = await Promise.all(
    rawVaultEntries.map(async (entry) => {
      if (entry.discoveredModels?.length) return entry;
      const target = resolveOpenCodeStandaloneVaultTarget(entry.record);
      if (!target) return entry;
      const before = params.catalog.standaloneCatalogState(target.baseUrl);
      const discoveredModels = await params.catalog
        .discoverStandaloneEndpointModels(target.baseUrl, entry.secret)
        .catch(() => []);
      const after = params.catalog.standaloneCatalogState(target.baseUrl);
      if (
        before.status !== after.status
        || before.discoveredCount !== after.discoveredCount
        || before.error !== after.error
      ) {
        standaloneStateChanged = true;
      }
      return discoveredModels.length > 0
        ? { ...entry, discoveredModels }
        : entry;
    }),
  );
  // Settings' provider/vault rows and the Providers step read this cached
  // state; without a notice they keep saying "not checked" or "pending"
  // until a manual refresh. A cached read changes nothing and sends nothing.
  if (openCodeProviderStateChanged || standaloneStateChanged) {
    void params.emitProviderStatusUpdated().catch(() => undefined);
  }
  return buildOpenCodeProviderConfig({
    providers,
    providerKeys,
    vaultEntries,
    localContextWindows,
    gateways,
    ...(params.outpostPolicy ? { outpostPolicy: params.outpostPolicy } : {}),
  });
}

function didCatalogStatesChange(
  before: readonly CodexModelProviderCatalogState[],
  after: readonly CodexModelProviderCatalogState[],
): boolean {
  if (before.length !== after.length) return true;
  for (let i = 0; i < before.length; i += 1) {
    const prev = before[i];
    const next = after[i];
    if (
      prev.id !== next.id
      || prev.status !== next.status
      || prev.discoveredCount !== next.discoveredCount
      || prev.error !== next.error
      || prev.truncated !== next.truncated
      || prev.harnessSupport !== next.harnessSupport
      || prev.harnessSupportNote !== next.harnessSupportNote
    ) {
      return true;
    }
  }
  return false;
}
