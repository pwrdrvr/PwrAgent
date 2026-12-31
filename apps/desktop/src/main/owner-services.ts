import { ownerCapabilities, subscribeLocalTranscript } from "./app-server/owner-capabilities";
import { KnowledgeService } from "./knowledge/knowledge-service";
import { embeddingAgentTool } from "./agent-tools/pwragent-embeddings-tool";
import { buildProjectSearchTool } from "./agent-tools/project-search-tool";
import { createOwnerProjectSearch } from "./project-search/owner-project-search";
import { createProjectSearchService } from "./project-search/project-search-service";
import { createOwnerEmbeddingRuntime } from "./embeddings/embedding-runtime";
import { installManagedEmbeddingArtifacts, readManagedEmbeddingArtifacts } from "./embeddings/managed-embedding-artifacts";
import { managedEmbeddingAvailable, MANAGED_EMBEDDING_REVISION } from "./embeddings/managed-embedding-manifest";
import { createManagedEmbeddingOwner } from "./embeddings/managed-embedding-owner";
import { startManagedEmbeddingProcess } from "./embeddings/managed-embedding-process";
import { resolveActiveProfileDir, resolvePwragentRoot } from "./profile";
import { resolveScratchProjectsRoots } from "./app-server/scratch-projects";
import { tmpdir } from "node:os";
import { factoryOpenPrAuthority, resolveEffectiveProjectWorkflow } from "@pwragent/shared/factory-workflow";
import { createFactoryRemoteDispatch } from "./factory/factory-peer-dispatch";
import { createFactoryDispatchHost } from "./factory/factory-dispatch-host";
import { createFactoryHeldWork, factoryProjectKeysHere } from "./factory/factory-held-work";
import { createDesktopFactoryFleet, placementAvailability } from "./factory/factory-fleet-wiring";
import { createFactoryFleetCommands } from "./factory/factory-fleet-command";
import type { FactoryDispatchOwner } from "@pwragent/owner-core/factory-dispatch-owner";
import type { FactoryFleetOwner } from "@pwragent/owner-core/factory-fleet-owner";
import { wireFactoryWorktreePool } from "./factory/factory-worktree-pool-owner";
import { factoryPoolBranchName } from "./factory/factory-worktree-pool-git";
import { isSharedFactoryProject } from "@pwragent/owner-core/factory-fleet";
import { FactoryProfileOwner } from "@pwragent/owner-core/factory-profile-owner";
import { factoryAdmissionSubject } from "@pwragent/owner-core/factory-admission";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { createFactoryOperatorCommands, lazyFactoryCommand } from "./factory/factory-operator-commands";
import { syncFactoryHeadlessInventory } from "./factory/factory-headless-inventory";
import { raiseFactoryRunNotice } from "./factory/factory-run-notice";
import { INVENTORY_INTERVAL_MS, startFactoryInventoryScheduler } from "./factory/factory-inventory-scheduler";
import { FactoryBoardChecks, installFactoryBoardSource } from "./factory/factory-board-checks";
import { factoryDispatchThread, resolveFactoryDispatchBackend } from "./factory/factory-dispatch-backend";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import type { FactoryRun } from "@pwragent/shared/factory-autopilot";
import { createOwnerFactoryAutopilot } from "./factory/factory-autopilot-runtime";
import { factorySettingsLimits, readOwnerFactoryCost } from "./factory/factory-cost";
import {
  createFactoryDeliveryLoopRuntime,
  type FactoryDeliveryLoopRuntime,
} from "./factory/factory-delivery-loop-runtime";
import {
  createFactoryDeliveryLoopLinearClient,
  createLinearFactoryTracker,
} from "./factory/factory-delivery-loop-linear";
import { createFactoryDeliveryLoopGithubClient } from "./factory/factory-delivery-loop-github";
import { createGithubFactoryTracker } from "./factory/factory-tracker-github";
import { createLocalFactoryTracker } from "./factory/factory-tracker-local";
import { createFactoryAtlassianClient } from "./factory/factory-tracker-atlassian";
import {
  createFactoryDeliveryLoopStorage,
  createFactoryDispatchIntentStorage,
  createFactoryWorkHolderStorage,
  createFactoryDispatchReceiptStorage,
  createFactoryWorkItemDagStorage,
} from "./storage/factory-admission-storage";
import {
  createFactoryFederationPlacementService,
  factoryPeerLoad,
  FactoryPeerUnsupportedError,
} from "./factory/factory-federation-placement";
import { collectFederationLoadStatus } from "./federation/federation-host-info";
import {
  createCachedOperatorReplyChecker,
  createFactoryDeliveryLoopOwnerWiring,
  dispatchOrReuseDeliveryLoopThread,
  observeOperatorReplyOnThread,
  observeThreadAsDeliveryLoopTaskStatus,
  projectDirFromKey,
} from "./factory/factory-delivery-loop-wiring";
import {
  createDeliveryLoopIntakeTriager,
  createSystemOneJevTriageClient,
} from "./factory/factory-intake-triage";
import {
  isDecisionProviderEnabled,
  readSystemOneTarget,
} from "./openai-decisions/decision-provider-targets";
import { resolveGitHubRepoForDirectory } from "./pr-status/git-remote";
import { createFactoryAutopilotExecution } from "./factory/factory-autopilot-execution";
import {
  createFactoryAutopilotLanding,
  evaluateProjectAutopilotGuards,
  evaluateProjectAutopilotGuardsBatch,
} from "./factory/factory-autopilot-landing";
import {
  appendProjectChangelogFile,
  createFactoryAutopilotPostMerge,
  writeRevertEvalCaseToCohortFile,
} from "./factory/factory-autopilot-post-merge";
import { createFactoryAutopilotSteward } from "./factory/factory-autopilot-steward";
import {
  createGitReviewTriagePort,
  resolveTier1DecisionPort,
  runTwoTierReviewTriage,
} from "./factory/factory-review-triage-runtime";
import { wireSetupProposals } from "./factory/setup-proposal-owner";
import { wireOwnerFactoryTools } from "./factory/factory-owner-tools-wiring";
import { createFactoryLaunchOwner } from "./factory-launch-owner";
import { factoryLaunchAuthority } from "./factory/factory-launch-authority";
import { createFactoryLaunchSpendStorage, onFactoryWorkflowRevision } from "./storage/factory-admission-storage";
import { observeFactoryRevisions } from "./federation/pwf3-desktop-event-publisher";
import { readFactoryDeliveryRemote } from "./factory/factory-branch-evidence";
import { pushFactoryLaunchHead } from "./factory-launch-git";
import { createRecoveryClassifier } from "./factory-recovery-classifier";
import {
  closeGithubPullRequest,
  createClientAutoMergeCoordinator,
  type ClientMergeLiveState,
  dispatchWalkthroughMessageAndReview,
  executeClosePrAndSettle,
  fetchGithubPrLiveSnapshot,
  factoryChangePaths,
  postGithubPrUndoComment,
} from "./factory/factory-autopilot-live-pr";
import { createFactoryLinkedThreadReader } from "./factory/factory-linked-threads";
import { setLocalThreadSettled } from "./app-server/thread-settle-service";
import { setSettledThreadsReleaser } from "./app-server/settled-thread-release";
import { setOperatorRequestScope } from "./app-server/thread-dependency-operator-requests";
import { setLocalThreadSnooze } from "./app-server/thread-snooze-service";
import { desktopThreadPullRequestMergeDeps } from "./pr-status/desktop-thread-pull-request-merge";
import { mergeThreadPullRequest } from "./pr-status/thread-pull-request-merge";
import {
  explicitlyTrackedFactoryPath,
  isFactoryProjectTracked,
  localFactoryOwner,
  registeredFactoryProject,
} from "./factory/factory-local-authority";
import { createOwnerFactoryBranchReview } from "./factory/factory-branch-review-runtime";
import { createOwnerFactoryAdmission } from "./factory/factory-admission-runtime";
import { assertDesktopProviderAutomationAllowed } from "./settings/provider-automation-policy-service";
import path from "node:path";
import { normalizeWorktreePathForComparison } from "./app-server/linked-directory-identity";
import type { ApprovedLabCheckout } from "./resource-checkouts/pwrsuitelab-checkout-adapter";
import { createResourceCheckoutToolHandler } from "./agent-tools/pwragent-resource-checkout-agent-tools";
import { disposeResourceCheckouts, initializeResourceCheckouts } from "./resource-checkouts/checkout-runtime";
import { createDesktopBackendRegistry } from "./app-server/backend-registry-wiring";
import { ProfileThreadOwnerAdmission } from "@pwragent/owner-core/thread-owner-admission";
import { createResearchOwnerIdentity } from "./research/research-owner-identity";
import { initializeResearchRuntime, closeResearchRuntime } from "./research/research-runtime";
import { bindResearchRegistry, createResearchRegistryPorts } from "./research/research-registry";
import { buildThreadIdentityKey, isAcpBackendId } from "@pwragent/shared/contracts/navigation";
import { initializeDesktopAutomationService, prepareDesktopAutomationShutdown, disposeDesktopAutomationService } from "./automations/desktop-automation-service";
import { initializeScheduledThreadActionService } from "./scheduled-actions/scheduled-thread-action-service";
import { createRegistryAutoCompactionMonitor } from "./app-server/thread-auto-compaction-monitor";
import { createRegistryTurnRecoveryController } from "./app-server/thread-turn-recovery-controller";
import type { ThreadTodosChangedEvent } from "@pwragent/shared/contracts/thread-todos";
import {
  disposeThreadTodoService, getThreadTodoService, setThreadTodoDependencyMarker, setThreadTodoHandsOffRuleWriter,
} from "./thread-todos/thread-todo-runtime";
import { subscribeManagedRuntimeProgress } from "./managed-runtime-progress";
import { disposeOwnerMessagingServices, wireOwnerMessagingServices } from "./owner-messaging-wiring";
import type { DesktopMessagingRuntime } from "./messaging/messaging-runtime";
import { createShutdownBarrier } from "./shutdown-barrier";
import { disposeDesktopSettingsService, closeDesktopSettingsCommandDiscovery } from "./settings/desktop-settings-singleton";
import { resetSharedCommandDiscovery } from "./settings/command-discovery";
import { closeForgeHostDiscovery, getForgeHostRegistry, resetForgeHostDiscovery } from "./pr-status/forge-host-registry";
import { disposeDesktopMessagingRuntime } from "./messaging/messaging-runtime";
import { disposeDesktopFederationRuntime, getExistingDesktopFederationRuntime } from "./federation/federation-runtime";
import { disposeRuntimeMessagingLeaseCoordinator, getExistingRuntimeMessagingLeaseCoordinator } from "./runtime-messaging-lease";
import { disposeRuntimeFederationLeaseCoordinator, getExistingRuntimeFederationLeaseCoordinator } from "./runtime-federation-lease";
import { disposeRuntimeLeaseManager, getExistingRuntimeLeaseManager } from "./runtime-lease-manager";
import { stopAllCodexEnvironmentDetachedCommands } from "./app-server/codex-environment-runtime";
import { disposeScheduledThreadActionService } from "./scheduled-actions/scheduled-thread-action-service";
import { disposeAppState, stopProfileRuntimeHeartbeatRefresh } from "./storage/desktop-state-lifecycle";
import type { AppServerThreadMessageOrigin } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  DesktopSettingsConfigPatch,
} from "@pwragent/shared/contracts/settings";
import { type OwnerHostServices, getOwnerHostServices, rendererSubscribers } from "./owner-host";
import { initializeDesktopConfigStore } from "./settings/config-store/desktop-config-store-singleton";
import { initializeDesktopSettingsService } from "./settings/desktop-settings-singleton";
import { initializeDesktopBackendRegistry } from "./app-server/backend-registry";
import { readCreationNavigationIndex, readPublishedCreationNavigationIndex, resetNavigationIndexReads } from "./app-server/navigation-query-source";
import { appendViewerNavigationPins, loadViewerNavigationPins } from "./app-server/navigation-viewer-pins";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { disposeDesktopAppServerService, getDesktopAppServerService, initializeDesktopAppServerService, startAppServerOwnerNavigation } from "./app-server/desktop-app-server-service";
import { GithubPrFetcher, setGithubThreadMergeObserver } from "./pr-status/github-pr-fetcher";
import { setGitLabThreadMergeObserver } from "./pr-status/gitlab-pr-fetcher";
import { createGitHubRepositoryParentLookup } from "./pr-status/github-repository-parent";
import type { OutpostOwner } from "./federation/owner-access";
import { initializeDesktopFederationRuntime } from "./federation/federation-runtime";
import { disposeManagedConnect, getManagedConnect } from "./federation/connect-service";
import { initializeDesktopMessagingRuntime } from "./messaging/messaging-runtime";
import { reconcileAppUpdateRestart, subscribeAgentUpdateNotices } from "./messaging/agent-update-notices";
import { MessagingAppUpdateControls, sameTarget } from "./messaging/app-update-controls";
import { pendingUpdateBlockingWork } from "./app-update-admission";
import { createAppUpdateNoticeStore } from "./storage/desktop-messaging-storage";
import { DEFAULT_DEVELOPMENT_WORKING_UPDATES_MODE } from "@pwragent/shared/contracts/messaging";
import { initializeRuntimeLeaseManager } from "./runtime-lease-manager";
import { initializeRuntimeFederationLeaseCoordinator } from "./runtime-federation-lease";
import { initializeRuntimeMessagingLeaseCoordinator } from "./runtime-messaging-lease";
import { installOwnerHostServices } from "./owner-host";
import { markAgentProjectRead } from "./app-server/agent-project-read";
import { getDesktopBackendRegistry, getExistingDesktopBackendRegistry } from "./app-server/backend-registry";
import { interruptStartupStorageMaintenance, runDiagnosticCaptureMaintenance, runStartupStorageMaintenance } from "./storage-maintenance";
import { removeRetiredCiArtifactStore } from "./pr-status/forge-artifact-download";
import { hadExistingAppStateDatabase, initializeDesktopState } from "./storage/desktop-state-lifecycle";
import { getDesktopStorageMaintenanceStorage } from "./storage/desktop-storage-maintenance";
import { getDesktopOverlayStore } from "./storage/desktop-overlay-store";
import {
  createOpenAIDecisionsAgentToolsHandler,
  disposeOpenAIDecisionsRuntime,
  flushOpenAIDecisionsUsage,
  getOpenAIDecisionsRail,
  recordOpenAIDecisionsAttemptsUsage,
  recordSystemOneDecisionUsage,
} from "./openai-decisions/openai-decisions-runtime";
import { readDecisionProvidersReadiness } from "./openai-decisions/decision-provider-targets";
import { readyDecisionProviders } from "@pwragent/shared/decision-models";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { createPwrAgentAppManagementHandler } from "./agent-tools/pwragent-app-management-service";
import type {
  CreateInstanceThreadToolArgs,
  CreateInstanceThreadResult,
  PwrAgentFederationContext,
} from "@pwragent/shared/contracts/federation-tools";
import { createStarMapAgentToolsHandler } from "./star-map/star-map-agent-tools-service";
import { createFederationAgentToolsHandler } from "./federation/federation-agent-tools-service";
import { RemoteProjectService, remoteProjectLaunchpadRequest } from "./federation/remote-project-service";
import { resolveDirectoryRegistrationKey } from "./app-server/directory-registration-service";
import { readGithubAuthToken } from "./pr-status/github-graphql-client";
import { discoverGhCommands } from "./settings/gh-discovery";
import { createFederatedThreadInspectionHandler } from "./federation/federated-thread-inspection-service";
import { createFederatedThreadMutationHandler } from "./federation/federated-thread-mutation-service";
import { createFederatedThreadReactionsHandler } from "./federation/federated-thread-reactions-service";
import { createFederatedThreadControlHandler, createFederatedThreadMessageHandler } from "./federation/federated-thread-message-service";
import { getDesktopFederationRuntime } from "./federation/federation-runtime";
import { applyFederationConfigPatch, subscribeFederationConfig } from "./federation/federation-config-subscription";
import { disposeMcpConnectionGatewayService, getMcpConnectionGatewayService, initializeMcpConnectionGatewayService, getExistingMcpConnectionGatewayService } from "./mcp-connections/mcp-connection-gateway-service";
import { setPwrSnapMediaReader } from "./transcript-images";
import { getMainLogger } from "./log";
import { recordStartupProfileEvent } from "./diagnostics/startup-profile-events";
import { loadDesktopMessagingConfigFromSettings } from "./messaging/messaging-config";
import { resolveRuntimeMessagingOverride } from "./runtime-flags";
import { getRuntimeMessagingLeaseCoordinator } from "./runtime-messaging-lease";
import { getDesktopConfigStore, getDesktopSettingsService } from "./settings/desktop-settings-singleton";
import { issueProviderDiscoveryPermit, type ProviderDiscoveryPermit } from "./settings/provider-discovery-permit";
import { type ForgeReadArgs, type ForgeReadOperation } from "./pr-status/forge-tool-contract";
import { installGithubMergeStackTransport } from "./pr-status/github-pr-fetcher";
import type { AgentToolCallContext } from "./agent-tools/agent-tool-definition";
import { createOwnerRoutedForgeReadHandler } from "./federation/federated-forge-read-service";
import { TerminalOutputReader } from "./terminal/terminal-output-reader";
import { combineTerminalOutputSources } from "./terminal/terminal-output-source";
import { navigationDiagnosticCause, navigationDiagnosticTrigger } from "../shared/navigation-diagnostic-cause";
import { setBundledGitLfsAdvisory } from "./bundled-git-lfs-advisory";
import { NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD, navigationQueryEventRequiresRefresh } from "@pwragent/shared/navigation-query-events";
import { type AgentEvent } from "@pwragent/shared/contracts/agent";
import { forgeRuleProjectLabel } from "@pwragent/shared/contracts/forge-agent-tools";
import { AUTOMATIONS_SCHEDULING_STATUS_EVENT_CHANNEL, CODEX_RESTART_STATUS_CHANGED_EVENT_CHANNEL, THREAD_ARCHIVE_SWEEP_STATUS_CHANGED_EVENT_CHANNEL, RESEARCH_CHANGED_EVENT_CHANNEL } from "../shared/ipc";
import { disposeThreadMaintenanceService, getThreadMaintenanceService } from "./thread-maintenance-runtime";
import { readFederationThreadPrWatchesRequest } from "./pr-status/thread-pr-watches-federation";
import { getDesktopNavigationQueryStore, resetDesktopNavigationQueryStore } from "./app-server/navigation-query-store";
import { getDesktopNavigationQueryPool, resetDesktopNavigationQueryPool } from "./app-server/navigation-query-pool";
import { disposeProjectForgeAutomationIndex } from "./app-server/project-forge-automation-index";
import { disposeRbacPolicyService } from "./messaging/rbac-policy-service";
import { readLocalNavigationDirectoryIndex } from "./app-server/navigation-directory-index";
import { setNavigationDetailPendingWakesProjector } from "./app-server/navigation-detail-service";
import { appServerService } from "./app-server/desktop-app-server-service";
import { startOwnerQueues } from "./owner-queue-services";
import { changesOperatorQueueMounts } from "./operator-requests/operator-request-mount-change";
import { disposeOperatorRequestService } from "./operator-requests/operator-request-runtime";

const MAIN_PROCESS_SHUTDOWN_TIMEOUT_MS = 12_000;
const RUNNING_TURNS_STOP_TIMEOUT_MS = 2_000;
const RUNNING_TURNS_SHUTDOWN_TIMEOUT_MS = RUNNING_TURNS_STOP_TIMEOUT_MS + 500;
const INTEGRATED_TERMINAL_SHUTDOWN_TIMEOUT_MS = 2_000;
const MESSAGING_SHUTDOWN_TIMEOUT_MS = 4_000;
const FEDERATION_SHUTDOWN_TIMEOUT_MS = 4_000;
const APP_SERVER_SHUTDOWN_TIMEOUT_MS = 7_500;
const MCP_CONNECTION_SHUTDOWN_TIMEOUT_MS = 2_000;
let federationLeaseReleasedSync = false;
let shutdownOwner: ReturnType<typeof createShutdownBarrier> | undefined;
let activeFactoryDeliveryLoop: FactoryDeliveryLoopRuntime | undefined;
let activeFactoryFleet: FactoryFleetOwner | undefined;
/** Set with the Federation peer handler. Finds the thread that has an item on this machine. */
let findHeldFactoryThread: FactoryDispatchOwner["heldThread"] | undefined;
const ownerSubscriptions = new Set<() => void>();

export interface OwnerStartOptions {
  bootMode: "active-profile" | "bootstrap";
  startedAt: number;
  shutdown?: {
    closeTerminal?: () => Promise<void>;
    closeMessagingStatus?: () => Promise<void>;
    closeAppServerIpc?: () => Promise<void>;
    observer?: Parameters<typeof createShutdownBarrier>[0]["observer"];
  };
  approvedLabCheckouts?: ReadonlyMap<string, ApprovedLabCheckout>;
  /**
   * The host shows a renderer and stamps the profile runtime marker when it
   * is ready, so launchers waiting for readiness wait for that stamp.
   */
  recordsRendererReady?: boolean;
  onStateInitialized?: (state: ReturnType<typeof initializeDesktopState>) => void;
}

let unsubscribeWorkingStateEvents: (() => void) | undefined;
/** Catches up a reconnecting peer's waits on threads settled while it was away. */
let unsubscribeSettledPeerCatchUp: (() => void) | undefined;
let unsubscribeNavigationRemoteEvents: (() => void) | undefined;
let unsubscribeCodexRestartStatus: (() => void) | undefined;
let unsubscribeThreadArchiveSweepStatus: (() => void) | undefined;
let unsubscribeRegistryEvents: (() => void) | undefined;
let mainProcessShutdownPromise: Promise<void> | undefined;
let ownerShutdownStarted = false;
const isDevelopment = process.env.NODE_ENV !== "production";
const mainLog = getMainLogger("pwragent:main");
async function closeResearchOwner(): Promise<void> {
  try { await closeResearchRuntime(); }
  catch (error) { mainLog.warn("research shutdown failed", { error: String(error) }); }
}
function invalidateNavigationEvent(event: AgentEvent): void {
  const navigationQueryPool = getDesktopNavigationQueryPool();
  if (event.notification.method === "thread/subAgentFailures/dismissed") {
    navigationQueryPool.invalidateExactOwner(event.federationTarget, {
      backend: event.backend, threadId: event.notification.params.threadId,
    }, "detail");
    return;
  }
  appServerService.invalidateThreadPendingWakes(event);
  const store = getDesktopNavigationQueryStore();
  store.observeAttentionEvent(event);
  store.observePrEligibilityEvent(event);
  if (event.notification.method === "federation/eventStream/changed" && event.notification.params.navigationContinuous) return;
  if (event.notification.method === "thread/turnQueue/reordered") {
    navigationQueryPool.invalidateExactOwner(event.federationTarget, {
      backend: event.backend, threadId: event.notification.params.threadId,
    }, "queue");
    return;
  }
  // A PR watch notice can leave collections current and still fence exact detail.
  if (!navigationQueryEventRequiresRefresh(event.notification.method)) return;
  const params = event.notification.params as { threadId?: string; parentThreadId?: string; thread?: { id?: string } } | undefined;
  const threadId = params?.threadId ?? params?.parentThreadId ?? params?.thread?.id;
  if (navigationQueryEventRequiresRefresh(event.notification.method, event.notification.params)) {
    navigationQueryPool.invalidateQueryOwner(event.federationTarget, navigationDiagnosticCause(event), navigationDiagnosticTrigger(event), event);
  }
  if (event.notification.method === NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD) return;
  navigationQueryPool.invalidateExactOwner(event.federationTarget,
    typeof threadId === "string" ? { backend: event.backend, threadId } : undefined);
}
function startStartupSettingsDiscovery(permit: ProviderDiscoveryPermit): void {
  void getDesktopSettingsService()
    .refreshStartupDiscovery(permit)
    .catch((error) => {
      mainLog.warn("startup settings discovery failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
}

function prewarmInitialThreadList(permit: ProviderDiscoveryPermit): void {
  if (!getDesktopConfigStore().read("onboarding").completed) {
    mainLog.info("startup thread list prewarm deferred until onboarding completes");
    // Nothing re-enters this function when the wizard completes in the same
    // process, so no startup Codex discovery is coming. Say so, or every
    // surface that waits on `isCodexDiscoveryPending()` waits for the life of
    // the process — the startup landing included.
    getDesktopSettingsService().markStartupCodexDiscoverySkipped();
    recordStartupProfileEvent({
      type: "startup-thread-list-prewarm:deferred",
    });
    return;
  }
  const startedAt = Date.now();
  startStartupSettingsDiscovery(permit);
  // The durable thread snapshot painted below is allowed to appear
  // immediately. A cold profile has no executable selection yet, though, so
  // this live provider refresh waits only until Codex has a usable selection.
  // A warm profile uses its pinned last-known-good executable immediately;
  // discovery updates the next launch in the background.
  //
  // It must NOT hang off the prewarm `listThreads` result. This chain owns the
  // only `navigation/providerThreads/refreshed` emit, which is the renderer's
  // sole automatic trigger to re-read backend summaries; a rejected prewarm —
  // a broken Codex being exactly when that happens — would otherwise leave the
  // renderer holding a stale `discoveryPending` summary with nothing left to
  // clear it.
  const startupProviderRefresh = getDesktopSettingsService().resolveCodexCommand()
    // A missing executable must still publish the provider's degraded state.
    .catch(() => undefined)
    .then(async () => {
      // A pending quit confirmation can be canceled. Resource shutdown owns
      // permanent startup admission, just as it owns the boot guards below.
      if (ownerShutdownStarted) return;
      await getDesktopBackendRegistry().refreshProvidersAtStartup(permit);
    })
    .catch((error) => {
      mainLog.warn("startup provider refresh failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  // Token Miser preparation carries the same dependency — reading its server
  // capabilities opens the app-server, which cannot resolve an executable
  // until startup discovery has published a selection. Running it from the
  // registry constructor raced that and left Token Miser recorded as
  // unavailable for the whole session.
  //
  // It queues behind the provider refresh rather than beside it: preparation
  // can spawn `codex plugin marketplace` subprocesses,
  // and the refresh above owns the event that releases the renderer's startup
  // hold. Contending with it would delay first paint to no purpose.
  // Its own chain, so an archive sweeper failure cannot leave idle Codex
  // threads (and their MCP servers) loaded for the whole session.
  void startupProviderRefresh.then(() => {
    if (ownerShutdownStarted) return;
    getExistingDesktopBackendRegistry()?.startCodexIdleThreadUnsubscriber();
  }).catch((error) => {
    mainLog.warn("startup idle Codex thread unsubscriber initialization failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  // The idle app-server recycle is the leak backstop; it gets its own chain
  // for the same reason.
  void startupProviderRefresh.then(() => {
    if (ownerShutdownStarted) return;
    getExistingDesktopBackendRegistry()?.startCodexAppServerRecycler();
  }).catch((error) => {
    mainLog.warn("startup Codex app server recycler initialization failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  // And for idle ACP sessions.
  void startupProviderRefresh.then(() => {
    if (ownerShutdownStarted) return;
    getExistingDesktopBackendRegistry()?.startAcpIdleSessionCloser();
  }).catch((error) => {
    mainLog.warn("startup idle ACP session closer initialization failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  // Continuations a quiet restart left start once providers can take a
  // turn, a few threads at a time.
  void startupProviderRefresh.then(async () => {
    if (ownerShutdownStarted) return;
    try {
      await getDesktopAppServerService().resumeInterruptedStackOperations();
    } finally {
      getExistingDesktopBackendRegistry()?.beginRestartContinuationDispatch();
    }
  }).catch((error) => {
    mainLog.warn("restart continuation dispatch failed to start", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  void startupProviderRefresh.then(() => {
    if (ownerShutdownStarted) return;
    getExistingDesktopBackendRegistry()?.startThreadArchiveSweeper();
  }).catch((error) => {
    mainLog.warn("startup thread archive sweeper initialization failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  void startupProviderRefresh.then(async () => {
    if (ownerShutdownStarted) return;
    const registry = getExistingDesktopBackendRegistry();
    if (!registry) return;
    await registry.resumeArchiveCleanupsAtStartup();
  }).catch((error) => {
    mainLog.warn("archived worktree repair interrupted", { error: error instanceof Error ? error.message : String(error) });
  });
  void startupProviderRefresh
    .then(async () => {
      if (ownerShutdownStarted) return;
      await getDesktopBackendRegistry().prepareTokenMiserRuntimeAtStartup();
    })
    .catch((error) => {
      mainLog.warn("startup Token Miser preparation failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  void getDesktopBackendRegistry()
    .listThreads({
      callerReason: "startup-prewarm",
      limit: 50,
      maxPages: 1,
      skipArchivedMetadataRefresh: true,
    })
    .then((threads) => {
      recordStartupProfileEvent({
        type: "startup-thread-list-prewarm:completed",
        detail: {
          count: threads.length,
          durationMs: Date.now() - startedAt,
        },
      });
      if (!isDevelopment) {
        return;
      }
      mainLog.info("startup thread list prewarm completed", {
        count: threads.length,
        durationMs: Date.now() - startedAt,
      });
    })
    .catch((error) => {
      recordStartupProfileEvent({
        type: "startup-thread-list-prewarm:failed",
        detail: {
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        },
      });
      if (!isDevelopment) {
        return;
      }
      mainLog.warn("startup thread list prewarm failed", {
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      });
    });
}

function createManagedEmbeddingRuntime(settings: ReturnType<typeof initializeDesktopSettingsService>) {
  const directory = path.join(resolveActiveProfileDir(), "models", "managed-embeddings", MANAGED_EMBEDDING_REVISION);
  return createManagedEmbeddingOwner({
    readSelection: () => settings.readModelsConfig().embeddings,
    enableSelection: (expected) => settings.activateManagedEmbeddings(expected),
    findInstalled: (signal) => readManagedEmbeddingArtifacts(directory, signal),
    install: (signal, progress) => installManagedEmbeddingArtifacts(directory, signal, progress),
    start: startManagedEmbeddingProcess,
  });
}

let ownerStartup: Promise<OwnerServices> | undefined;
export type OwnerServices = Awaited<ReturnType<typeof constructOwnerServices>>;

export function startOwnerServices(host: OwnerHostServices, options: OwnerStartOptions): Promise<OwnerServices> {
  if (ownerStartup) throw new Error("startOwnerServices() has already been called.");
  ownerStartup = Promise.resolve().then(() => constructOwnerServices(host, options));
  return ownerStartup;
}

async function constructOwnerServices(host: OwnerHostServices, options: OwnerStartOptions) {
  if (ownerShutdownStarted) throw new Error("Owner startup was cancelled by shutdown.");
  // Bootstrap graduation starts another owner in this process after clearing the quit flag.
  const startup = ownerStartup;
  const isRunning = (): boolean => !ownerShutdownStarted && ownerStartup === startup;
  installOwnerHostServices(host);
  ownerSubscriptions.add(subscribeManagedRuntimeProgress((event) => host.renderer.managedRuntimeProgress(event)));
  let managedEmbeddings: ReturnType<typeof createManagedEmbeddingOwner> | undefined;
  shutdownOwner = createShutdownBarrier({
    globalTimeoutMs: MAIN_PROCESS_SHUTDOWN_TIMEOUT_MS,
    logger: mainLog,
    observer: options.shutdown?.observer,
    phases: [
      [
        {
          // Ask each backend to stop its running turns while messaging and
          // federation still listen, so chats and peers see those turns end as
          // interrupted instead of never hearing that they ended.
          name: "running-turns",
          timeoutMs: RUNNING_TURNS_SHUTDOWN_TIMEOUT_MS,
          run: async () => {
            activeFactoryDeliveryLoop?.stop();
            activeFactoryDeliveryLoop = undefined;
            await closeResearchOwner();
            await getExistingDesktopBackendRegistry()?.stopRunningTurnsForShutdown({
              timeoutMs: RUNNING_TURNS_STOP_TIMEOUT_MS,
            });
          },
        },
        {
          name: "remote-project-clones",
          timeoutMs: FEDERATION_SHUTDOWN_TIMEOUT_MS,
          run: () => getExistingDesktopFederationRuntime()?.drainRemoteProjectClones(),
        },
      ],
      {
        name: "integrated-terminal",
        timeoutMs: INTEGRATED_TERMINAL_SHUTDOWN_TIMEOUT_MS,
        run: async () => {
          await options.shutdown?.closeTerminal?.();
        },
      },
      [
        {
          name: "messaging",
          timeoutMs: MESSAGING_SHUTDOWN_TIMEOUT_MS,
          run: async () => {
            await options.shutdown?.closeMessagingStatus?.();
            disposeOwnerMessagingServices();
            await disposeDesktopMessagingRuntime();
            if (host.runtimePolicy?.exclusiveProfileOwner) getExistingRuntimeLeaseManager()?.release("messaging", "thread_owner");
          },
        },
        {
          name: "federation",
          timeoutMs: FEDERATION_SHUTDOWN_TIMEOUT_MS,
          run: async () => {
            // Registry events can continue through the app-server drain. Renderer
            // delivery needs federation to hydrate and route those events.
            disposeOwnerRendererEvents();
            await disposeManagedConnect();
            appServerService?.stopPeerOperatorRequests();
            await disposeDesktopFederationRuntime();
            // Release the profile lease only after the listener is down: a
            // replacement that acquired while the old socket was still bound
            // would hit EADDRINUSE, keep the lease, and stay degraded even
            // after this process exits. If this phase rejects or times out,
            // the will-quit/process-exit sync dispose releases instead.
            releaseOwnerFederationLeaseSync();
          },
        },
      ],
      {
        name: "settings-discovery",
        timeoutMs: APP_SERVER_SHUTDOWN_TIMEOUT_MS,
        run: async () => {
          await Promise.all([closeOwnerCommandDiscovery(), managedEmbeddings?.dispose()]);
        },
      },
      {
        name: "app-server",
        timeoutMs: APP_SERVER_SHUTDOWN_TIMEOUT_MS,
        run: async () => {
          // Batched decision spend is written while the registry is alive.
          await flushOpenAIDecisionsUsage().catch((error: unknown) => mainLog.warn("decision usage flush failed", { error: String(error) }));
          await options.shutdown?.closeAppServerIpc?.();
          await disposeAppServerOwnerServices();
          if (host.runtimePolicy?.exclusiveProfileOwner) getExistingRuntimeLeaseManager()?.release("federation", "thread_owner");
        },
      },
      {
        name: "mcp-connections",
        timeoutMs: MCP_CONNECTION_SHUTDOWN_TIMEOUT_MS,
        run: async () => {
          await getExistingMcpConnectionGatewayService()?.close();
        },
      },
    ],
  });
  const bootMode = options.bootMode;
  const readDiagnosticRetentionHours = () => getDesktopConfigStore().read("general").settings.diagnosticCaptureRetentionHours;
  const state = initializeDesktopState(bootMode, bootMode === "active-profile" ? () => {
    if (!ownerShutdownStarted) void runDiagnosticCaptureMaintenance(readDiagnosticRetentionHours());
  } : undefined, { recordsRendererReady: options.recordsRendererReady });
  options.onStateInitialized?.(state);
  // The startup maintenance worker serializes rollout replacement with this
  // registration before the ACP registry can accept work for the profile.
  const leaseManager = initializeRuntimeLeaseManager({
    exitedInstanceIds: host.runtimePolicy?.exitedRuntimeInstanceIds,
    recordInstance: bootMode === "active-profile",
  });
  if (host.runtimePolicy?.exclusiveProfileOwner) {
    for (const kind of ["federation", "messaging"] as const) {
      const result = leaseManager.acquire(kind, "thread_owner");
      if (!result.acquired) throw new Error(`Profile ${kind} lease is held by another runtime (${result.holder.instanceId}); stop that owner before starting Outpost.`);
    }
  }
  const launchpadStore = getDesktopOverlayStore();
  const config = initializeDesktopConfigStore({
    appVersion: host.application.getVersion(),
    applyProviderModelDefaults: (previous, next) => launchpadStore.applyProviderModelDefaults(previous, next),
    onboardingCompletedByHost: Boolean(host.runtimePolicy?.exclusiveProfileOwner && host.runtimePolicy.codexCommand),
  });
  const settings = initializeDesktopSettingsService();
  const federationLease = initializeRuntimeFederationLeaseCoordinator();
  const messagingLease = initializeRuntimeMessagingLeaseCoordinator();
  const mcpGateway = initializeMcpConnectionGatewayService();
  const resolveGitHubRepositoryParent = createGitHubRepositoryParentLookup((...args) =>
    getDesktopAppServerService().getForgeCiClient().requestGithub(...args));
  const registry = initializeDesktopBackendRegistry(() => createDesktopBackendRegistry({
    ownerAdmission: new ProfileThreadOwnerAdmission(() => leaseManager),
    configStore: config,
    resolveGitHubRepositoryParent: (fork) => settings.isForgeEnabled("github")
      ? resolveGitHubRepositoryParent(fork) : undefined,
    useMachineAcpDiscovery: !host.runtimePolicy || host.runtimePolicy.enabledBackends.some(isAcpBackendId),
    useMachineClaudeDiscovery: !host.runtimePolicy || host.runtimePolicy.enabledBackends.includes("claude"),
  }));
  managedEmbeddings = bootMode === "active-profile" && options.recordsRendererReady && managedEmbeddingAvailable()
    ? createManagedEmbeddingRuntime(settings) : undefined;
  if (managedEmbeddings) {
    ownerSubscriptions.add(config.subscribe(["models"], managedEmbeddings.reconcile));
    ownerSubscriptions.add(managedEmbeddings.dispose);
    managedEmbeddings.reconcile();
  }
  const { embeddings, mcp: mcpEmbeddings } = createOwnerEmbeddingRuntime(
    settings, isRunning, undefined, managedEmbeddings?.connection,
  );
  const knowledge = new KnowledgeService(undefined, mcpEmbeddings, () => {
    if (!isRunning() || bootMode !== "active-profile") throw Error("Knowledge requires an active owner.");
    registry.assertOwnerAdmission();
  });
  if (bootMode === "active-profile") registry.setKnowledgeService(knowledge);
  registry.setEmbeddingAgentTool(() => embeddingAgentTool(
    mcpEmbeddings,
    async (caller) => Boolean(caller.turnId) && await registry.resolveAgentCallerExecutionMode(caller) === "full-access",
    async (caller, fullAccess) => ({
      allowedRoots: [
        ...await registry.resolveThreadFileAccessRoots(caller.backend, caller.threadId),
        ...(fullAccess ? [...resolveScratchProjectsRoots(), tmpdir()] : []),
      ],
      privateStorageRoots: [...registry.getLocalFilePrivateStorageRoots(), resolvePwragentRoot()],
    }),
  ));
  const projectSearch = createProjectSearchService({
    privateStorageRoots: () => [...registry.getLocalFilePrivateStorageRoots(), resolvePwragentRoot()],
  });
  registry.setProjectSearchTool(buildProjectSearchTool({
    service: projectSearch,
    embeddings: mcpEmbeddings,
    workspace: ({ backend, threadId }) => registry.resolveThreadWorkspaceCwd(backend, threadId),
    roots: ({ backend, threadId }) => registry.resolveThreadFileAccessRoots(backend, threadId),
  }));
  const service = initializeDesktopAppServerService();
  const searchProject = createOwnerProjectSearch({
    service: projectSearch,
    embeddings,
    projectDirectory: (directoryKey) => service.projectDirectory(directoryKey),
    threadDirectory: (backend, threadId) => registry.resolveThreadWorkspaceCwd(backend, threadId),
  });
  ownerSubscriptions.add(installGithubMergeStackTransport({
    requestGithubForOperatorMergePreflight: (...args) => service.getForgeCiClient().requestGithubForOperatorMergePreflight(...args),
  }));
  const scheduledActions = initializeScheduledThreadActionService(
    registry,
    (todo) => getThreadTodoService().resolveStartedReview(todo),
    (request) => getThreadTodoService().validateMessagingReviewTodo(request),
  );
  const automations = initializeDesktopAutomationService(registry);
  if (bootMode === "active-profile") {
    registry.onEvent(async (event) => {
      const method = event.notification.method;
      if (method === "thread/archived" || method === "thread/unarchived") {
        await interruptStartupStorageMaintenance();
        getDesktopStorageMaintenanceStorage().observeArchive(event.backend, event.notification.params.threadId, method === "thread/archived");
      }
    });
  }
  const federationRuntime = initializeDesktopFederationRuntime();
  const creationViewerPins = {
    prepare: async () => {
      const pins = await loadViewerNavigationPins(launchpadStore, federationRuntime.remoteThreadSummaries(), { reconcileMounts: false });
      return (index: NavigationQueryIndex) =>
        pins.length ? appendViewerNavigationPins(index, pins) : index;
    },
  };
  registry.setCreationNavigationReader(
    (signal) => readCreationNavigationIndex(registry, signal, creationViewerPins),
    (signal) => readPublishedCreationNavigationIndex(registry, signal, creationViewerPins),
  );
  if (bootMode === "active-profile") {
    federationRuntime.setRemoteProjectService(new RemoteProjectService({
      roots: () => host.runtimePolicy
        ? (host.runtimePolicy.remoteProjectWorkspaceRoot ? [host.runtimePolicy.remoteProjectWorkspaceRoot] : [])
        : settings.readFederationConfig().remoteProjectRoots ?? [],
      canManageProjects: (source) => !ownerShutdownStarted && federationRuntime.remoteProjectViewerIsUncontained(source)
        && settings.readFederationConfig().remoteProjectManagerIds?.includes(source) === true,
      readGithubToken: async () => {
        const gh = await discoverGhCommands({ configuredCommand: settings.resolveGhCommandPreference() });
        return gh.selectedCommand ? readGithubAuthToken(gh.selectedCommand, "github.com") : null;
      },
      register: async (project) => {
        const directoryKey = await resolveDirectoryRegistrationKey(project.directoryPath, () => launchpadStore.listDirectoryLaunchpads());
        const response = await registry.ensureDirectoryLaunchpad(remoteProjectLaunchpadRequest({ ...project, directoryKey }));
        return response.launchpad.directoryKey;
      },
    }));
  }
  const resourceCheckoutsEnabled = () => getDesktopSettingsService().resolveResourceCheckoutsEnabled?.() === true;
  const resourceCheckouts = bootMode === "active-profile"
    ? await initializeResourceCheckouts(
      federationRuntime, options.approvedLabCheckouts, host.application.isPackaged,
      ({ backend, threadId }) => getExistingDesktopBackendRegistry()?.getThreadInfo({ backend, threadId })?.title,
      resourceCheckoutsEnabled,
      ({ backend, threadId }) => {
        const summary = getExistingDesktopBackendRegistry()?.getCachedThreadSummary({ backend, threadId });
        if (!summary) return undefined;
        const directories: string[] = [];
        for (const directory of summary.linkedDirectories ?? []) {
          const candidate = directory.kind === "worktree" ? directory.worktreePath : directory.path;
          if (candidate) directories.push(candidate);
        }
        if (summary.projectKey && path.isAbsolute(summary.projectKey)) {
          directories.push(summary.projectKey);
        }
        return directories;
      },
    )
    : undefined;
  const factoryProfileOwner = new FactoryProfileOwner(leaseManager, () => bootMode === "active-profile" && isRunning());
  if (bootMode === "active-profile") {
    await federationRuntime.prepareFactoryLocalIdentity();
    if (!isRunning()) throw new Error("Owner startup was cancelled by shutdown.");
    factoryProfileOwner.recover();
    ownerSubscriptions.add(() => { leaseManager.release("factory"); });
  }
  const factoryLeaseHeld = () => factoryProfileOwner.status().held;
  const boardChecks = new FactoryBoardChecks(() => factoryProfileOwner.leaseId);
  const factoryOwner = {
    federation: federationRuntime,
    leaseHeld: factoryLeaseHeld,
  };
  const factoryAdmission = resourceCheckouts && createOwnerFactoryAdmission({ ...factoryOwner, checkouts: resourceCheckouts });
  const factoryScaling = resourceCheckouts && lazyFactoryCommand(async () => {
    const { createOwnerFactoryScaling } = await import("./factory/factory-scaling-runtime");
    return createOwnerFactoryScaling(factoryOwner);
  });
  const factoryOperator = bootMode === "active-profile" && !host.runtimePolicy?.factoryBuilderWorkspaceRoot;
  const factoryBranchReview = bootMode === "active-profile" && createOwnerFactoryBranchReview(
    registry, federationRuntime, factoryLeaseHeld,
  );
  if (resourceCheckouts) registry.setResourceCheckoutHandler(
    createResourceCheckoutToolHandler(
      resourceCheckouts,
      (context, resourceId, key, continuation) => service.registerResourceCheckoutContinuation(context, resourceId, key, continuation),
      (context, { instanceId, ...target }, prompt, bind) => registry.sendResourceCheckoutHandoff(context, {
        ...target, ...(instanceId === resourceCheckouts.handoffInstanceId() ? {} : { instanceId }),
      }, prompt, bind),
      {
        ending: (context, resourceId) => service.beginResourceCheckoutWithdrawal(context, resourceId),
        ended: (context, resourceId) => service.withdrawEndedResourceCheckoutContinuations(context, resourceId),
        registered: (context, resourceId, requestKey) => service.hasResourceCheckoutContinuation(context, resourceId, requestKey),
      },
    ),
    (entry, id) => service.prepareResourceCheckoutWakeup(entry, id),
    resourceCheckoutsEnabled,
    (backend, threadId) => resourceCheckouts.hasAgentCheckoutToCleanUp(backend, threadId),
  );
  getDesktopBackendRegistry().setPwrAgentAppManagementHandler(
    createPwrAgentAppManagementHandler({
      authorize: (context, phase) => registry.canManagePwrAgent(context, false, phase === "accepted"),
      prepareRestart: (context, verification) => registry.prepareAgentRestartVerification(context, verification),
      runtimeId: registry.getAppManagementRuntimeId(),
      startedAt: options.startedAt,
      version: () => host.application.getVersion(),
      readCodexAppServerDiagnostics: async () =>
        await getExistingDesktopBackendRegistry()?.readCodexAppServerDiagnostics(),
    }),
  );
  // Reads the view the Star Map renderer publishes, so an Agent turn can
  // resolve "that thread" and "its cloud" against what is on screen.
  getDesktopBackendRegistry().setPwrAgentStarMapHandler(
    createStarMapAgentToolsHandler({
      openThread: (args) => getDesktopBackendRegistry().isPrivateDirectorWorker(args.backend, args.threadId)
        ? Promise.resolve({ ok: false, error: { code: "forbidden", message: "Director voice workers cannot be opened." } })
        : host.threads.openThread(args),
      // It raises the window and replaces the operator's selection; only
      // the Voice manager acts on the operator's spoken request to open one.
      mayOpenThread: (caller) => getDesktopBackendRegistry().canDirectorOpenThread(caller),
    }),
  );
  // Registered OpenAI Decisions: seven fixed tools over a profile registry.
  // The key stays in the settings secret store until an invoke needs it.
  // A batch's moves are announced to its thread's windows (the Decisions
  // tab and the strip above the composer read it); a background batch
  // wakes the thread with a queued turn when it ends.
  let researchServiceRef: ReturnType<typeof initializeResearchRuntime> | undefined;
  const decisionHandler = createOpenAIDecisionsAgentToolsHandler({
    routing: registry.turnRouting,
    settings: getDesktopSettingsService(),
    recordUsageLines: async (lines) =>
      await registry.recordOpenAIDecisionsUsageLines(lines),
    announceBatch: async (update) =>
      await getDesktopBackendRegistry().publishDecisionBatchUpdate(update),
    wakeThread: async (caller, wake) =>
      await getDesktopBackendRegistry().deliverDecisionBatchWakeup({ ...caller, ...wake }),
    resolveThreadRoots: async (caller) =>
      await getDesktopBackendRegistry().resolveThreadFileAccessRoots(caller.backend, caller.threadId),
    privateStorageRoots: () => getDesktopBackendRegistry().getLocalFilePrivateStorageRoots(),
    resolveCallerResearchRuns: (caller) => researchServiceRef?.memberRuns({
      backend: caller.backend as AppServerBackendKind,
      threadId: caller.threadId,
    }) ?? [],
    resolveResearchRunContext: (caller, runId) => researchServiceRef?.runParticipants(runId, {
      backend: caller.backend as AppServerBackendKind,
      threadId: caller.threadId,
    }),
    onBackgroundBatchSettled: (caller, woken) => {
      if (woken) return;
      researchServiceRef?.observeDecisionBatchFinished({
        backend: caller.backend as AppServerBackendKind,
        threadId: caller.threadId,
      });
    },
  });
  registry.setPwrAgentOpenAIDecisionsHandler(decisionHandler);
  const factoryCommands = factoryOperator ? createFactoryOperatorCommands({
    publication: {
      ...factoryOwner,
      prepareCreatePolicy: (threadId, repository, standing) => standing
        ? registry.prepareFactoryStandingForgePolicy(threadId, repository, "pull_requests")
        : registry.prepareOperatorPullRequestPolicy(threadId, repository),
      github: async (...args) => {
        if (!settings.isForgeEnabled("github")) throw new Error("GitHub reads are disabled.");
        return service.getForgeCiClient().requestGithub(...args);
      },
    },
    landing: {
      ...factoryOwner,
      githubEnabled: () => settings.isForgeEnabled("github"),
      github: (...args) => service.getForgeCiClient().requestGithubForOperatorMergePreflight(...args),
      githubStanding: (...args) => service.getForgeCiClient().requestGithub(...args),
    },
    standing: {
      ...factoryOwner,
      prepareQueuePolicy: (threadId, repository) => registry.prepareFactoryStandingForgePolicy(threadId, repository, "approve_merge"),
      assess: (threadId, authority, input) => decisionHandler.invokeFactoryAssessment({ backend: "codex", threadId },
        authority, input, AbortSignal.timeout(60_000)),
      track: (threadId, url, fence) => registry.trackFactoryPullRequest(threadId, url, fence),
    },
    readPrStatus: async (key) => (await service.readFactoryCachedPrStatus(key))?.pr,
  }) : undefined;
  if (factoryCommands) service.onPrStatusTransition(factoryCommands.observeStandingPr);
  let factoryAutopilotStewardRef: ReturnType<typeof createFactoryAutopilotSteward> | undefined;
  let factoryAutopilotLandingRef: ReturnType<typeof createFactoryAutopilotLanding> | undefined;
  let factoryAutopilotExecutionRef: ReturnType<typeof createFactoryAutopilotExecution> | undefined;
  let factoryAutopilotPostMergeRef: ReturnType<typeof createFactoryAutopilotPostMerge> | undefined;
  let factoryClientAutoMergeRef: ReturnType<typeof createClientAutoMergeCoordinator> | undefined;
  let factoryConditionalMergeRef: ReturnType<typeof wireOwnerFactoryTools>["conditionalMerge"];
  const MAX_TRACKED_AUTOPILOT_HOOKS = 200;
  const setBoundedMap = <K, V>(map: Map<K, V>, key: K, value: V) => {
    map.set(key, value);
    while (map.size > MAX_TRACKED_AUTOPILOT_HOOKS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };
  const pendingQueuedReviewTriggers = new Map<string, {
    backend: AppServerBackendKind;
    threadId: string;
    triggerReview: () => Promise<void>;
  }>();
  const activeStewardTurns = new Map<string, {
    projectKey: string;
    runId: string;
    repository: string;
    prNumber: number;
    previousHeadOid: string;
    threadRef?: string;
  }>();
  const terminalPrLifecycles = new Map<string, "closed" | "merged">();
  const recordTerminalPrLifecycle = (prUrl: string | undefined, lifecycle: "closed" | "merged") => {
    const normalized = normalizeFactoryPrUrl(prUrl);
    if (!normalized) return;
    setBoundedMap(terminalPrLifecycles, normalized, lifecycle);
  };
  const linkedThreads = createFactoryLinkedThreadReader({
    readAttachments: () => getDesktopOverlayStore().listLocalThreadPullRequestAttachments(),
    isThreadRunning: (thread) => Boolean(registry.threadSettleBusy(thread)),
    isThreadArchived: (thread) => registry.getThreadInfo(thread)?.archived === true,
    readThreadActivity: (thread) => registry.getCachedThreadActivity(thread),
    readPrLifecycle: (key) => terminalPrLifecycles.get(key),
  });
  const squashMergeAutopilotPr = async (params: {
    live?: ClientMergeLiveState;
    run?: { projectKey: string; repository: string; prUrl?: string; threads: { builder?: string; steward?: string } };
    projectKey: string;
    repository: string;
    prNumber: number;
    prUrl: string;
    headOid?: string;
  }): Promise<{ merged: boolean; summary: string }> => {
    if (!settings.isForgeEnabled("github")) {
      throw new Error("GitHub mutations are disabled in Settings.");
    }
    const key = normalizeFactoryPrUrl(params.prUrl);
    const linked = key ? linkedThreads.readRefs([key]).get(key) : undefined;
    const guards = evaluateProjectAutopilotGuards({
      projectKey: params.projectKey,
      repository: params.repository,
      prUrl: params.prUrl,
      threadId: linked?.threadId ?? parseThreadUrl(params.run?.threads.builder ?? params.run?.threads.steward ?? "")?.threadId,
    });
    if (guards.handsOff) throw new Error("Blocked by repository hands-off rule.");
    if (guards.mergeHeld) throw new Error("Blocked by active Continue After merge hold.");
    if (guards.forgeAutomationPaused) throw new Error("Forge Automation is paused for this project.");
    if (params.headOid && params.repository) {
      const live = params.live ?? await fetchGithubPrLiveSnapshot({
        requestGithub: (...args) => service.getForgeCiClient().requestGithub(...args),
        repository: params.repository,
        prNumber: params.prNumber,
      });
      if (!live) {
        throw new Error(`Unable to confirm current head SHA for #${params.prNumber} before squash merge.`);
      }
      if (live.lifecycle !== "open") {
        throw new Error(`Pull request #${params.prNumber} is ${live.lifecycle}, not open.`);
      }
      if (live.draft) {
        throw new Error(`Pull request #${params.prNumber} is still a draft.`);
      }
      if (live.headOid && live.headOid.toLowerCase() !== params.headOid.toLowerCase()) {
        throw new Error(`Pull request #${params.prNumber} head moved from ${params.headOid.slice(0, 7)} to ${live.headOid.slice(0, 7)}; review new commits before merging.`);
      }
      if (live.mergeableState === "conflicting" || live.mergeableState === "dirty") {
        throw new Error(`Pull request #${params.prNumber} has merge conflicts.`);
      }
    }
    if (linked) {
      const deps = desktopThreadPullRequestMergeDeps(async () => {});
      const result = await mergeThreadPullRequest(
        deps,
        {
          backend: linked.backend,
          threadId: linked.threadId,
          url: params.prUrl,
          method: "squash",
        },
        { expectedHeadSha: params.headOid },
      );
      recordTerminalPrLifecycle(params.prUrl, "merged");
      return { merged: true, summary: result.summary };
    }
    const fetcher = new GithubPrFetcher();
    const result = await fetcher.mergePullRequest({
      pullRequest: params.prUrl,
      expectedHeadSha: params.headOid,
      method: "squash",
      assertCanMerge: () => {},
      checkStackOrder: true,
    });
    recordTerminalPrLifecycle(params.prUrl, "merged");
    return { merged: true, summary: result.summary };
  };
  const dispatchAutopilotTransition = async (transition: Parameters<NonNullable<typeof factoryAutopilotExecutionRef>["handleTransition"]>[0]) => {
    await factoryAutopilotExecutionRef?.handleTransition(transition);
    await factoryAutopilotStewardRef?.handleTransition(transition);
    await factoryAutopilotLandingRef?.handleTransition(transition);
    await factoryAutopilotPostMergeRef?.handleTransition(transition);
  };
  const readSpendingLimits = (projectKey: string, repositoryKey?: string) => factorySettingsLimits(
    getDesktopConfigStore().read("factory"), projectKey, federationRuntime.localFederationInstanceId() ?? "", repositoryKey,
  );
  const factoryAutopilot = factoryOperator ? createOwnerFactoryAutopilot({
    leaseHeld: factoryLeaseHeld,
    profileOwner: factoryProfileOwner,
    resolveProjectRepository: (projectKey) => service.resolveFactoryProjectOrigin(projectKey),
    resolvePolicySelection: (projectKey) => service.resolveFactoryPolicySelection(projectKey),
    requireExactHeadReview: () => settings.resolveFactoryRequireExactHeadReview(),
    isSharedProject: async (projectKey) => {
      const { fleet } = getDesktopConfigStore().read("factory");
      return await isSharedFactoryProject(
        fleet, projectKey, async (key) => await service.resolveCanonicalRepositoryKeyForProject(key),
      );
    },
    readLocalPolicy: (key) => getDesktopConfigStore().read("factory").projectPolicies?.[key],
    updateLocalPolicy: async (projectKey, patch) => {
      await settings.writeConfigPatchTargeted({ factory: { projectPolicy: { projectKey, patch } } });
      service.invalidateFactoryReviewPolicy(projectKey);
    },
    setProjectTracking: (projectKey, tracked) =>
      service.setFactoryProjectTracking(projectKey, tracked, () => factoryProfileOwner.require()),
    readGuards: async (lookup) => evaluateProjectAutopilotGuards(lookup),
    readGuardsBatch: async (lookups) => evaluateProjectAutopilotGuardsBatch(lookups),
    resolveLinkedThreads: linkedThreads.readSnapshot,
    resolveLinkedThreadRefs: linkedThreads.readRefs,
    readCost: readOwnerFactoryCost,
    readThreadEstimateUsd: (thread) => getDesktopOverlayStore().readThreadsSpendUsd?.([thread]) ?? 0,
    readSpendingAuthority: readSpendingLimits,
    resolveFleetRepositoryKey: async (projectKey) => Object.keys(getDesktopConfigStore().read("factory").fleet ?? {}).length
      ? await service.resolveCanonicalRepositoryKeyForProject(projectKey).catch(() => undefined) : undefined,
    snoozeThread: async ({ threadRef, snoozedUntil }) => {
      const parsed = parseThreadUrl(threadRef);
      if (!parsed?.backend || !parsed.threadId) {
        throw new Error("Invalid thread reference for snooze.");
      }
      await setLocalThreadSnooze({
        backend: parsed.backend,
        threadId: parsed.threadId,
        snoozedUntil,
      });
    },
    closePrAndSettle: async ({ repository, prNumber, prUrl, settleThread, linkedThread }) => {
      if (!settings.isForgeEnabled("github")) {
        throw new Error("GitHub mutations are disabled in Settings.");
      }
      return await executeClosePrAndSettle(
        {
          closePullRequest: async (target) => {
            await closeGithubPullRequest({
              requestGithub: (...args) => service.getForgeCiClient().requestGithub(...args),
              repository: target.repository,
              prNumber: target.prNumber,
            });
            recordTerminalPrLifecycle(target.prUrl, "closed");
          },
          readThreadOpenPrUrls: linkedThreads.readOpenPrUrls,
          settleThread: async (thread) => {
            const response = await setLocalThreadSettled({
              backend: thread.backend,
              threadId: thread.threadId,
              settled: true,
            });
            return { refusal: response.refusal };
          },
        },
        {
          repository,
          prNumber,
          prUrl,
          settleThread,
          linkedThread,
        },
      );
    },
    dispatchThreadMessage: async ({ threadRef, message, reviewTiming }) => {
      const parsed = parseThreadUrl(threadRef);
      if (!parsed?.backend || !parsed.threadId) {
        throw new Error("Invalid thread reference.");
      }
      return await dispatchWalkthroughMessageAndReview(
        {
          submitTurn: async ({ backend, threadId, text }) => {
            const submitted = await registry.submitTurn({
              backend,
              threadId,
              input: [{ type: "text", text }],
              origin: "manual",
            }, "desktop");
            return {
              status: submitted.status === "started" ? "started" : "queued",
              turnId: submitted.status === "started" ? submitted.turnId : undefined,
              queueEntryId: submitted.status === "queued" ? submitted.entry.id : undefined,
            };
          },
          submitReview: async ({ backend, threadId }) => {
            const submitted = await registry.submitReview({
              backend,
              threadId,
              target: { type: "uncommittedChanges" },
            });
            return { status: submitted.status };
          },
          scheduleReviewAfterQueuedTurn: ({ backend, threadId, queueEntryId, triggerReview }) => {
            setBoundedMap(pendingQueuedReviewTriggers, queueEntryId, { backend, threadId, triggerReview });
          },
        },
        {
          backend: parsed.backend,
          threadId: parsed.threadId,
          message,
          reviewTiming,
        },
      );
    },
    squashMergePr: squashMergeAutopilotPr,
    onClientMergeCandidate: async (run, prState) => {
      await factoryClientAutoMergeRef?.evaluateRun(run, prState);
    },
    refreshPrDetails: async ({ projectKey, run, repository, prNumber, prUrl }) => {
      if (!settings.isForgeEnabled("github") || !repository) return;
      const snapshot = await fetchGithubPrLiveSnapshot({
        requestGithub: (...args) => service.getForgeCiClient().requestGithub(...args),
        repository,
        prNumber,
        includePatch: true,
      });
      if (!snapshot) return;
      // Refresh inventory only. The shared owner assessor supplies risk with
      // verified CI, review, complete diff and spending authority.
      const changedFiles = factoryChangePaths(snapshot);
      const filesIncomplete = !snapshot.headOid || !snapshot.baseOid || !snapshot.patchFiles?.length
        || snapshot.changedFilesTruncated === true;
      const { policy } = await factoryAutopilot!.readPolicy(projectKey);
      if (!factoryLeaseHeld()) return;
      let targetRun = run;
      if (!targetRun) {
        const created = factoryAutopilot!.engine.attachOrUpdateManualPr({
          projectKey,
          repository,
          repositoryId: snapshot.repositoryId ?? repository,
          prNumber,
          title: `Pull request #${prNumber}`,
          url: prUrl,
          headOid: snapshot.headOid,
          baseOid: snapshot.baseOid,
          draft: snapshot.draft,
          lifecycle: snapshot.lifecycle,
          mergeableState: snapshot.mergeableState,
          changedFiles,
          filesIncomplete,
          reviewDecision: snapshot.reviewDecision,
          policy,
        });
        targetRun = created.run;
        if (created.changed) await dispatchAutopilotTransition(created);
      } else {
        const observed = factoryAutopilot!.engine.applyEvent(projectKey, targetRun.id, {
          kind: "pr_observed",
          effectiveMode: policy.autopilot.mode,
          prNumber,
          prUrl,
          headOid: snapshot.headOid ?? targetRun.headOid,
          baseOid: snapshot.baseOid ?? targetRun.baseOid,
          draft: snapshot.draft,
          lifecycle: snapshot.lifecycle,
          mergeableState: snapshot.mergeableState,
          changedFiles,
          filesIncomplete,
          reviewDecision: snapshot.reviewDecision,
          at: Date.now(),
        });
        targetRun = observed.run;
        if (observed.changed) await dispatchAutopilotTransition(observed);
      }
      if (snapshot.reviewComments.length > 0 && snapshot.headOid) {
        const commentsResult = factoryAutopilot!.engine.applyEvent(projectKey, targetRun.id, {
          kind: "review_comments_observed",
          headOid: snapshot.headOid,
          comments: snapshot.reviewComments,
          at: Date.now(),
        });
        targetRun = commentsResult.run;
        if (commentsResult.changed) await dispatchAutopilotTransition(commentsResult);
      }
      for (const approval of snapshot.humanApprovals) {
        const approved = factoryAutopilot!.engine.applyEvent(projectKey, targetRun.id, {
          kind: "approval_recorded",
          approval,
          at: approval.approvedAt || Date.now(),
        });
        targetRun = approved.run;
        if (approved.changed) await dispatchAutopilotTransition(approved);
      }
    },
    onTransition: dispatchAutopilotTransition,
    onRunsPruned: (_projectKey, prunedRuns) => {
      if (prunedRuns.length === 0) return;
      getThreadTodoService().withdrawFactoryNotices({
        runIds: prunedRuns.map((run) => run.id),
        result: "Withdrawn: outside Factory scope",
      });
    },
    onProjectUntracked: (projectKey, prunedRuns) => {
      getThreadTodoService().withdrawFactoryNotices({
        projectKey,
        runIds: prunedRuns.map((run) => run.id),
        result: "Withdrawn: project untracked from Factory",
      });
    },
    onError: (message, details) => mainLog.warn(message, details),
  }) : undefined;
  async function dispatchBackend(projectKey: string, isolatedBuilder = false): Promise<AppServerBackendKind> {
    const preferred = (await factoryAutopilot?.readPolicy(projectKey))?.policy.preferredBackend;
    return resolveFactoryDispatchBackend({
      preferred, isolatedBuilder,
      readDefault: async () => (await getDesktopOverlayStore().getLaunchpadDefaults())?.backend,
      listAvailable: async () => new Set((await registry.listBackends({ includeUnavailable: true })).backends
        .filter((entry) => entry.available).map((entry) => entry.kind)),
    });
  }
  function notifyFactoryRun(run: FactoryRun, key: string, title: string, detail: string) {
    const available = (owner: { backend: AppServerBackendKind; threadId: string }, fromOverlay = false) => {
      const summary = registry.getCachedThreadSummary(owner);
      if ((!fromOverlay && !summary) || summary?.archivedAt !== undefined) return false;
      const key = buildThreadIdentityKey(owner.backend, owner.threadId);
      return !getDesktopOverlayStore().readManagedSubAgentThreadKeysForOwners([key]).has(key);
    };
    const linked = run.prUrl && service.factoryNoticeThread(run.prUrl, (owner) => available(owner, true));
    const hasBoundThread = Boolean(
      linked
      || run.linkedThread?.threadRef
      || run.threads.builder
      || run.threads.spec
      || run.threads.steward
      || run.threads.reviewer
      || run.threads.verifier,
    );
    // Never materialize project-level To-do cards for unowned passive manual PR runs
    // on projects that are not explicitly tracked in Factory.
    if (
      run.source.kind === "manual_pr"
      && !hasBoundThread
      && !isFactoryProjectTracked(run.projectKey, getDesktopConfigStore().read("factory"))
    ) {
      return false;
    }
    return raiseFactoryRunNotice(getThreadTodoService(), run, { key, title, detail }, linked ? buildThreadUrl(linked) : undefined,
      linked ? undefined : available);
  }
  if (factoryAutopilot) {
    const scheduler = startFactoryInventoryScheduler({
      beginCheck: key => boardChecks.begin(key, "inventory", INVENTORY_INTERVAL_MS),
      discoveryFailed: () => boardChecks.invalidate("inventory"),
      leaseHeld: () => factoryLeaseHeld() && settings.isForgeEnabled("github"),
      recoverOwner: () => { factoryProfileOwner.recover(); },
      list: async () => {
        const factoryConfig = getDesktopConfigStore().read("factory");
        const launchpads = await getDesktopOverlayStore().listDirectoryLaunchpads();
        const rows = new Map(launchpads.map((row) => [row.directoryKey, row]));
        const keys = new Set([
          ...rows.keys(),
          ...Object.keys(factoryConfig.tracking ?? {}),
          ...Object.keys(factoryConfig.projectPolicies ?? {}),
        ]);
        return Array.from(keys).flatMap((key) => {
          const row = rows.get(key);
          const directory = explicitlyTrackedFactoryPath(key, factoryConfig, row);
          return directory && !row?.hiddenFromDirectoryList
            ? [{ key, label: row?.directoryLabel ?? directory, path: directory, tracked: true }] : [];
        });
      },
      mode: async (key) => (await factoryAutopilot.readPolicy(key)).policy.autopilot.mode,
      sync: async (project, active) => {
        const allowed = () => active() && service.factoryAllowsBackgroundPolling(project.key);
        if (!allowed()) return "paused";
        const refinery = await service.evaluateLocalFactoryRefineryAuthority(project.key, {
          leaseHeld: factoryLeaseHeld(),
        });
        if (!refinery.authorized) return "not_checking";
        const inventory = await service.readFactoryInventory(project.key, allowed);
        if (!inventory || inventory.projectKey !== project.key) return "unknown";
        let complete = false;
        await syncFactoryHeadlessInventory(project.key, inventory, allowed, factoryAutopilot,
          (...args) => service.getForgeCiClient().requestGithub(...args),
          async (input) => { await factoryAutopilotPostMergeRef?.observeMainCommits(input); },
          () => { complete = true; });
        if (!complete) return "unknown";
        return { state: inventory.pullRequests.length ? "outstanding" : "clear", observedAt: inventory.authority.observedAt };
      },
      failed: (error) => mainLog.warn("Factory inventory sync failed", { error: String(error) }),
    });
    ownerSubscriptions.add(scheduler.stop);
    factoryClientAutoMergeRef = createClientAutoMergeCoordinator(factoryAutopilot.engine, {
      readLiveState: (run, prNumber) => fetchGithubPrLiveSnapshot({
        repository: run.repository, prNumber,
        requestGithub: (...args) => service.getForgeCiClient().requestGithub(...args),
      }),
      readGuards: (run) => evaluateProjectAutopilotGuards({
        projectKey: run.projectKey,
        repository: run.repository,
        prUrl: run.prUrl,
        threadId: parseThreadUrl(run.threads.builder ?? run.threads.steward ?? "")?.threadId,
      }),
      squashMergePullRequest: async ({ run, live, prNumber, prUrl, headOid }) => {
        const refinery = await service.evaluateLocalFactoryRefineryAuthority(run.projectKey, {
          leaseHeld: factoryLeaseHeld(),
        });
        if (!refinery.authorized) {
          throw new Error(refinery.detail);
        }
        const mode = (await factoryAutopilot.readPolicy(run.projectKey)).policy.autopilot.mode;
        const current = factoryAutopilot.engine.readRun(run.projectKey, run.id);
        if (!factoryLeaseHeld() || (mode !== "semi_auto" && mode !== "enforce")
          || current?.clientMergeQueue?.status !== "merging" || current.clientMergeQueue.armedAt !== run.clientMergeQueue?.armedAt
          || current.headOid !== headOid || normalizeFactoryPrUrl(current.prUrl) !== normalizeFactoryPrUrl(prUrl) || current.repository !== run.repository) {
          throw new Error("Factory no longer authorizes this client merge.");
        }
        return await squashMergeAutopilotPr({
          live,
          run,
          projectKey: run.projectKey,
          repository: run.repository,
          prNumber,
          prUrl,
          headOid,
        });
      },
      onTransition: dispatchAutopilotTransition,
      onError: (message, details) => mainLog.warn(message, details),
    });
    factoryAutopilotPostMergeRef = createFactoryAutopilotPostMerge(factoryAutopilot.engine, {
      notifyRequester: async ({ run, message }) => {
        mainLog.info("Factory Autopilot merged PR notification", {
          runId: run.id,
          prNumber: run.prNumber,
          message,
        });
        return notifyFactoryRun(run, `factory-merged-${run.id}`, `Merged ${run.repository}#${run.prNumber}`, message);
      },
      appendChangelog: async ({ run, entry, prNumber }) => {
        const projectDir = run.projectKey.startsWith("directory:")
          ? run.projectKey.slice("directory:".length)
          : "";
        if (!projectDir) return false;
        return await appendProjectChangelogFile(path.join(projectDir, "CHANGELOG.md"), entry, prNumber);
      },
      recordRevertEvalCase: async ({ run, evalCase }) => {
        const projectDir = run.projectKey.startsWith("directory:")
          ? run.projectKey.slice("directory:".length)
          : "";
        if (!projectDir) return { evalCaseId: evalCase.id };
        const cohortPath = path.join(projectDir, "evals", "managed-review", "cohorts", "factory-reverts.json");
        const result = await writeRevertEvalCaseToCohortFile(cohortPath, evalCase, run.repository);
        return { evalCaseId: result.evalCaseId, cohortPath: result.cohortPath };
      },
      notifyRevert: async ({ run, revert, evalCaseId }) => {
        notifyFactoryRun(run, `factory-revert-${run.id}-${revert.oid}`, `Reverted ${run.repository}#${run.prNumber}`, revert.subject);
        mainLog.warn("Factory Autopilot detected revert on main", {
          runId: run.id,
          prNumber: run.prNumber,
          revertCommitOid: revert.oid,
          revertSubject: revert.subject,
          evalCaseId,
        });
      },
      onError: (message, details) => mainLog.warn(message, details),
    });
    factoryAutopilotExecutionRef = createFactoryAutopilotExecution(factoryAutopilot.engine, {
      startSpecThread: async ({ run, brief }) => {
        const projectDir = run.projectKey.startsWith("directory:")
          ? run.projectKey.slice("directory:".length)
          : "";
        if (!projectDir) return undefined;
        const backend = await dispatchBackend(run.projectKey);
        assertDesktopProviderAutomationAllowed({
          provider: backend,
          callerOrigin: "factory",
        });
        factoryProfileOwner.require();
        const started = await registry.startThread({
          backend,
          cwd: projectDir,
          directoryKey: run.projectKey,
          workMode: "local",
        });
        factoryProfileOwner.require();
        await registry.submitTurnIfIdle({
          routing: { callerKind: "factory", stepKind: "factory_dispatch", role: "steward", projectKey: run.projectKey },
          backend,
          threadId: started.threadId,
          input: [{ type: "text", text: brief }],
          canAdmit: factoryLeaseHeld,
          origin: "automation",
          messageOrigin: { kind: "automation" },
        });
        return { threadId: started.threadId, threadRef: buildThreadUrl({ threadId: started.threadId, backend }) };
      },
      admitWorktreeBuilder: async ({ run, brief }) => {
        const projectDir = run.projectKey.startsWith("directory:")
          ? run.projectKey.slice("directory:".length)
          : "";
        if (!projectDir) return undefined;
        const backend = await dispatchBackend(run.projectKey, Boolean(factoryAdmission && run.source.kind === "issue"));
        assertDesktopProviderAutomationAllowed({
          provider: backend,
          callerOrigin: "factory",
        });
        factoryProfileOwner.require();
        const started = await registry.startThread({
          backend,
          cwd: projectDir,
          directoryKey: run.projectKey,
          workMode: "worktree",
          requiredWorkMode: "worktree",
        });
        const state = await federationRuntime.localBackend().resolveThreadAdmissionState?.({
          backend,
          threadId: started.threadId,
        });
        const worktreePath = state?.thread?.linkedDirectories.find((entry) => entry.kind === "worktree")?.worktreePath
          ?? projectDir;
        const owner = localFactoryOwner(federationRuntime, factoryLeaseHeld);
        let approvalId: string | undefined;
        if (factoryAdmission && owner && worktreePath !== projectDir && run.source.kind === "issue") {
          const subject = factoryAdmissionSubject(run.projectKey, run.source.workItem);
          const platform = process.platform === "win32" || process.platform === "linux" ? process.platform : "darwin";
          const armed = await factoryAdmission.command({
            action: "arm",
            ...subject,
            repository: run.repository,
            owner,
            target: { ...owner, threadId: started.threadId, worktreePath },
            platform,
            requiresE2eVm: false,
            brief,
          });
          approvalId = armed.row.id;
          await factoryAdmission.command({ action: "dispatch", ...subject, brief });
        } else {
          factoryProfileOwner.require();
          await registry.submitTurnIfIdle({
            routing: { callerKind: "factory", stepKind: "factory_dispatch", role: "builder", projectKey: run.projectKey },
            backend,
            threadId: started.threadId,
            input: [{ type: "text", text: brief }],
            canAdmit: factoryLeaseHeld,
            origin: "automation",
            messageOrigin: { kind: "automation" },
          });
        }
        return {
          threadId: started.threadId,
          threadRef: buildThreadUrl({ threadId: started.threadId, backend }),
          worktreePath,
          approvalId,
        };
      },
      startFreshVerifierThread: async ({ run, brief }) => {
        const projectDir = run.projectKey.startsWith("directory:")
          ? run.projectKey.slice("directory:".length)
          : "";
        if (!projectDir) return undefined;
        const backend = await dispatchBackend(run.projectKey);
        assertDesktopProviderAutomationAllowed({
          provider: backend,
          callerOrigin: "factory",
        });
        factoryProfileOwner.require();
        const started = await registry.startThread({
          backend,
          cwd: projectDir,
          directoryKey: run.projectKey,
          workMode: "worktree",
          requiredWorkMode: "worktree",
        });
        factoryProfileOwner.require();
        await registry.submitTurnIfIdle({
          routing: { callerKind: "factory", stepKind: "factory_dispatch", role: "verifier", projectKey: run.projectKey },
          backend,
          threadId: started.threadId,
          input: [{ type: "text", text: brief }],
          canAdmit: factoryLeaseHeld,
          origin: "automation",
          messageOrigin: { kind: "automation" },
        });
        return { threadId: started.threadId, threadRef: buildThreadUrl({ threadId: started.threadId, backend }) };
      },
      onTransition: dispatchAutopilotTransition,
      isRefineryAuthorized: async (run) =>
        await service.evaluateLocalFactoryRefineryAuthority(run.projectKey, {
          leaseHeld: factoryLeaseHeld(),
        }),
      onError: (message, details) => mainLog.warn(message, details),
    });
    factoryAutopilotLandingRef = createFactoryAutopilotLanding(factoryAutopilot.engine, {
      isRefineryAuthorized: async (run) =>
        await service.evaluateLocalFactoryRefineryAuthority(run.projectKey, {
          leaseHeld: factoryLeaseHeld(),
        }),
      readGuards: (run) => evaluateProjectAutopilotGuards({
        projectKey: run.projectKey,
        repository: run.repository,
        prUrl: run.prUrl,
        threadId: parseThreadUrl(run.threads.builder ?? run.threads.steward ?? "")?.threadId,
      }),
      onError: (message, details) => mainLog.warn(message, details),
    });
    const reviewTriageGit = createGitReviewTriagePort();
    factoryAutopilotStewardRef = createFactoryAutopilotSteward(factoryAutopilot.engine, {
      isRefineryAuthorized: async (run) =>
        await service.evaluateLocalFactoryRefineryAuthority(run.projectKey, {
          leaseHeld: factoryLeaseHeld(),
        }),
      checkCommitAncestor: async ({ run, ancestorOid, descendantOid }) => {
        const projectDir = run.projectKey.startsWith("directory:")
          ? run.projectKey.slice("directory:".length)
          : "";
        if (!projectDir) return false;
        return await reviewTriageGit.isAncestor(projectDir, ancestorOid, descendantOid);
      },
      runReviewTriage: async ({ run, headOid }) => {
        const projectDir = run.projectKey.startsWith("directory:")
          ? run.projectKey.slice("directory:".length)
          : "";
        if (!projectDir) return undefined;
        const decision = await resolveTier1DecisionPort({
          settings,
          preference: run.policy.review.tier1Provider,
          recordUsage: recordOpenAIDecisionsAttemptsUsage,
          recordSystemOneUsage: recordSystemOneDecisionUsage,
        });
        return await runTwoTierReviewTriage({
          engine: factoryAutopilot.engine,
          projectKey: run.projectKey,
          runId: run.id,
          projectDir,
          headOid,
          baseOid: run.baseOid,
          prTitle: run.title,
          changedFiles: run.changedFiles,
          git: reviewTriageGit,
          decision,
        });
      },
      startPinnedReview: async ({ run, scope }) => {
        if (!scope.baseCommitOid) return undefined;
        assertDesktopProviderAutomationAllowed({
          provider: "codex",
          callerOrigin: "factory",
        });
        const projectDir = run.projectKey.startsWith("directory:")
          ? run.projectKey.slice("directory:".length)
          : "";
        if (!projectDir) return undefined;
        const host = factoryDispatchThread([run.threads.builder, run.threads.steward, run.threads.reviewer], "codex");
        let hostThreadRef = host?.ref;
        let threadId = host?.threadId;
        if (!threadId) {
          const started = await registry.startThread({
            backend: "codex",
            cwd: projectDir,
            directoryKey: run.projectKey,
            workMode: "local",
          });
          threadId = started.threadId;
          hostThreadRef = buildThreadUrl({ threadId: started.threadId, backend: "codex" });
        }
        const hostThreadId = threadId;
        const baseBranch = run.policy.source.ref
          .replace(/^refs\/remotes\/origin\//, "")
          .replace(/^refs\/heads\//, "")
          || "main";
        const reviewId = `autopilot:${run.id}:${scope.headCommitOid.slice(0, 7)}:r${scope.round}`;
        const response = await registry.startPinnedManagedBranchReview(hostThreadId, {
          id: reviewId,
          context: {
            workspacePath: projectDir,
            baseBranch,
            baseCommit: scope.baseCommitOid,
            headCommit: scope.headCommitOid,
          },
          beforeTurn: async () => {},
          observe: (reviewerThreadId, turnId, result) => {
            if (!result) return;
            const reviewerRef = reviewerThreadId
              ? buildThreadUrl({ threadId: reviewerThreadId, backend: "codex" })
              : hostThreadRef;
            void (async () => {
              if (result === "failed" || result === "cancelled") {
                await factoryAutopilotStewardRef?.recordReviewFailure({
                  projectKey: run.projectKey,
                  runId: run.id,
                  reason: `Pinned managed review ${result}.`,
                });
                return;
              }
              if (result === "inconclusive") {
                await factoryAutopilotStewardRef?.recordReviewFailure({
                  projectKey: run.projectKey,
                  runId: run.id,
                  reason: "Pinned managed review returned an inconclusive verdict.",
                });
                return;
              }
              const overlay = await getDesktopOverlayStore().getThreadOverlayState({
                backend: "codex",
                threadId: hostThreadId,
              });
              const entry = overlay?.managedReviewEntries?.find((item) => item.id === `managed-review:${turnId}:result`);
              const rawFindings = entry?.output?.findings ?? [];
              const findings = result === "findings" && rawFindings.length === 0
                ? [{
                    title: "Managed review reported findings",
                    body: entry?.output?.overall_explanation || "Inspect the review thread for details.",
                    confidence_score: 1,
                    priority: 1,
                    code_location: { absolute_file_path: "", line_range: { start: 0, end: 0 } },
                  }]
                : rawFindings;
              await factoryAutopilotStewardRef?.ingestManagedReviewFindings({
                projectKey: run.projectKey,
                runId: run.id,
                reviewId: turnId || reviewId,
                headOid: scope.headCommitOid,
                findings,
                threadRef: reviewerRef,
              });
              if (run.prNumber !== undefined) {
                await factoryConditionalMergeRef?.observeReviewSettled({
                  projectKey: run.projectKey,
                  repository: run.repository,
                  prNumber: run.prNumber,
                });
              }
            })().catch((error) => {
              mainLog.warn("Factory Autopilot failed to ingest pinned managed review verdict", {
                runId: run.id,
                turnId,
                result,
                error: error instanceof Error ? error.message : String(error),
              });
            });
          },
        });
        return { reviewId: response.turnId || reviewId, threadRef: hostThreadRef };
      },
      dispatchStewardFix: async ({ run, prompt }) => {
        const target = factoryDispatchThread([run.threads.steward, run.threads.builder]);
        const backend = target?.backend ?? await dispatchBackend(run.projectKey);
        assertDesktopProviderAutomationAllowed({
          provider: backend,
          callerOrigin: "factory",
        });
        const projectDir = run.projectKey.startsWith("directory:")
          ? run.projectKey.slice("directory:".length)
          : "";
        let targetRef = target?.ref;
        let threadId = target?.threadId;
        if (!threadId) {
          if (!projectDir) return undefined;
          factoryProfileOwner.require();
          const started = await registry.startThread({
            backend,
            cwd: projectDir,
            directoryKey: run.projectKey,
            workMode: "worktree",
            requiredWorkMode: "worktree",
          });
          threadId = started.threadId;
          targetRef = buildThreadUrl({ threadId: started.threadId, backend });
        }
        factoryProfileOwner.require();
        const submitted = await registry.submitTurnIfIdle({
          routing: { callerKind: "factory", stepKind: "factory_dispatch", role: "steward", projectKey: run.projectKey },
          backend,
          threadId,
          input: [{ type: "text", text: prompt }],
          canAdmit: factoryLeaseHeld,
          origin: "automation",
          messageOrigin: { kind: "automation" },
        });
        if (submitted.status === "started" && run.prNumber && run.headOid) {
          setBoundedMap(activeStewardTurns, `${backend}:${threadId}:${submitted.turnId}`, {
            projectKey: run.projectKey,
            runId: run.id,
            repository: run.repository,
            prNumber: run.prNumber,
            previousHeadOid: run.headOid,
            threadRef: targetRef,
          });
        }
        return submitted.status === "started"
          ? { threadRef: targetRef, turnId: submitted.turnId }
          : undefined;
      },
      postUndoNote: async ({ run, headOid, undoNote }) => {
        if (!settings.isForgeEnabled("github") || !run.repository || !run.prNumber) return;
        const body = `Factory Steward pushed \`${headOid.slice(0, 7)}\`.\n\n${undoNote}`;
        await postGithubPrUndoComment({
          requestGithub: (...args) => service.getForgeCiClient().requestGithub(...args),
          repository: run.repository,
          prNumber: run.prNumber,
          body,
        });
      },
      onTransition: dispatchAutopilotTransition,
      onError: (message, details) => mainLog.warn(message, details),
    });
    service.onPrStatusTransition((event) => {
      if (event.pr.lifecycleState === "closed" || event.pr.lifecycleState === "merged") {
        recordTerminalPrLifecycle(event.url, event.pr.lifecycleState);
      }
      factoryAutopilot.observePrStatusTransition(event);
      if (
        event.changed.lifecycleState?.to === "merged"
        && event.pr.number
        && typeof service.observeMergedPrForFactoryContinuation === "function"
      ) {
        void service.observeMergedPrForFactoryContinuation({
          prNumber: event.pr.number,
          prUrl: event.url,
          title: event.title,
          headSha: event.pr.headSha,
          baseBranch: event.pr.baseRefName,
          mergedAt: event.pr.mergedAt ?? Date.now(),
          source: "github_transition",
        }).catch((error: unknown) => {
          mainLog.warn("Factory post-merge continuation observer failed", {
            prUrl: event.url,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    }, { includeBaseOnly: true });
    ownerSubscriptions.add(registry.onEvent((event) => {
      const method = event.notification.method;
      const params = (event.notification.params ?? {}) as Record<string, unknown>;
      if (method === "thread/archived") {
        const archivedThreadId = typeof params.threadId === "string" ? params.threadId : undefined;
        if (archivedThreadId) {
          for (const [entryId, pending] of pendingQueuedReviewTriggers.entries()) {
            if (pending.backend === event.backend && pending.threadId === archivedThreadId) {
              pendingQueuedReviewTriggers.delete(entryId);
            }
          }
          const prefix = `${event.backend}:${archivedThreadId}:`;
          for (const key of activeStewardTurns.keys()) {
            if (key.startsWith(prefix)) activeStewardTurns.delete(key);
          }
        }
      }
      if (method === "turn/failed" || method === "turn/interrupted") {
        const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
        const turn = params.turn as { id?: string } | undefined;
        const turnId = turn?.id ?? (typeof params.turnId === "string" ? params.turnId : undefined);
        if (threadId && turnId) {
          activeStewardTurns.delete(`${event.backend}:${threadId}:${turnId}`);
        }
      }
      if (method === "thread/turnQueue/updated") {
        const queueEntryId = typeof params.queueEntryId === "string" ? params.queueEntryId : undefined;
        const status = typeof params.status === "string" ? params.status : undefined;
        if (queueEntryId && pendingQueuedReviewTriggers.has(queueEntryId)) {
          const pending = pendingQueuedReviewTriggers.get(queueEntryId)!;
          if (status === "started") {
            pendingQueuedReviewTriggers.delete(queueEntryId);
            void pending.triggerReview().catch((error) => {
              mainLog.warn("Factory walkthrough scheduled review after queued turn failed", {
                threadId: pending.threadId,
                error: error instanceof Error ? error.message : String(error),
              });
            });
          } else if (status === "cancelled" || status === "failed" || status === "terminal") {
            pendingQueuedReviewTriggers.delete(queueEntryId);
          }
        }
      }
      if (method === "turn/completed") {
        const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
        const turn = params.turn as { id?: string } | undefined;
        const turnId = turn?.id ?? (typeof params.turnId === "string" ? params.turnId : undefined);
        if (threadId && turnId) {
          const key = `${event.backend}:${threadId}:${turnId}`;
          const stewardTurn = activeStewardTurns.get(key);
          if (stewardTurn) {
            activeStewardTurns.delete(key);
            void (async () => {
              if (!settings.isForgeEnabled("github")) return;
              const live = await fetchGithubPrLiveSnapshot({
                requestGithub: (...args) => service.getForgeCiClient().requestGithub(...args),
                repository: stewardTurn.repository,
                prNumber: stewardTurn.prNumber,
              });
              if (live?.headOid && live.headOid !== stewardTurn.previousHeadOid) {
                await factoryAutopilotStewardRef?.recordStewardPush({
                  projectKey: stewardTurn.projectKey,
                  runId: stewardTurn.runId,
                  previousHeadOid: stewardTurn.previousHeadOid,
                  headOid: live.headOid,
                  summary: "Steward pushed fix commit after review turn.",
                  threadRef: stewardTurn.threadRef,
                });
              }
            })().catch((error) => {
              mainLog.warn("Factory Autopilot steward push check failed", {
                runId: stewardTurn.runId,
                error: error instanceof Error ? error.message : String(error),
              });
            });
          }
        }
      }
    }));
  }
  let factoryDeliveryLoop: FactoryDeliveryLoopRuntime | undefined;
  const readLaunchSetup = (projectKey: string) => service.factoryProjectSetup({ projectKey }, { explainDispatch: false });
  if (registry.turnRouting) {
    registry.turnRouting.factory = { registry, readSetup: readLaunchSetup };
  }
  const resolveDeliveryLoopHostLabel = (): string | undefined => {
    const owner = localFactoryOwner(federationRuntime, factoryLeaseHeld);
    return (owner ? federationRuntime.factoryExecutorHost(owner.instanceId)?.hostname?.trim() : undefined)
      || owner?.machineId;
  };
  const heldWork = factoryHeldWork(service, () => federationRuntime.knownLocalInstanceId());
  const factoryFleet = activeFactoryFleet = createDesktopFactoryFleet({
    service,
    federation: federationRuntime,
    config: getDesktopConfigStore(),
    settings: getDesktopSettingsService(),
    usedTodayUsd: (projectKey) => readOwnerFactoryCost(projectKey).usedUsd,
    workHolders: createFactoryWorkHolderStorage(),
    placedWork: async (repositoryKeys) => await heldWork.placedWork(repositoryKeys),
    localLabel: () => getDesktopConfigStore().read("federation").instanceLabel?.trim()
      || resolveDeliveryLoopHostLabel() || "This machine",
    leaseHeld: factoryLeaseHeld,
    isOnBattery: host.isOnBattery,
    now: Date.now,
    onError: (message, error) => mainLog.warn(message, { error: error instanceof Error ? error.message : String(error) }),
  });
  const factoryFleetCommands = createFactoryFleetCommands({
    fleet: factoryFleet,
    readFactory: () => getDesktopConfigStore().read("factory"),
    readSetup: readLaunchSetup,
    localRepositoryKeys: async () => (await service.listFactoryProjects())
      .flatMap((project) => project.repositoryKey ? [project.repositoryKey] : []),
    localInstanceId: () => federationRuntime.knownLocalInstanceId(),
    isContainedOutpost: (instanceId) => (instanceId === federationRuntime.knownLocalInstanceId()
      ? federationRuntime.localPlacementHostInfo().effectiveRole
      : federationRuntime.listFactoryPlacementPeers().find((peer) => peer.instanceId === instanceId)?.effectiveRole
    ) === "contained",
  });
  service.onFactoryRefineryChange = (repositoryKey) => factoryFleet.runBudgets(repositoryKey);
  ownerSubscriptions.add(() => {
    service.onFactoryRefineryChange = undefined;
    if (activeFactoryFleet === factoryFleet) activeFactoryFleet = undefined;
  });
  const launchAuthority = factoryLaunchAuthority({
    leaseHeld: factoryLeaseHeld,
    store: createFactoryLaunchSpendStorage(),
    readSetup: readLaunchSetup,
    usedTodayUsd: (projectKey, now) => readOwnerFactoryCost(projectKey, now).usedUsd,
    currentLimitUsd: (projectKey) => {
      const { setupUsd = Infinity, machineUsd = Infinity, fleetUsd = Infinity } = readSpendingLimits(projectKey);
      return Math.min(setupUsd, machineUsd, fleetUsd);
    },
    currentExplicitLimitUsd: (projectKey) => {
      const { machineUsd = Infinity, fleetUsd = Infinity } = readSpendingLimits(projectKey);
      const lowest = Math.min(machineUsd, fleetUsd);
      return Number.isFinite(lowest) ? lowest : undefined;
    },
    primaryRepository: async projectKey => {
      const project = await registeredFactoryProject(projectKey);
      if (!project) return;
      const remote = await readFactoryDeliveryRemote(project);
      if (remote?.host.toLowerCase() !== "github.com") return;
      const repository = remote.owner + "/" + remote.repo;
      const authority = await service.evaluateLocalFactoryRefineryAuthority(projectKey, { leaseHeld: factoryLeaseHeld() });
      if (authority.authorized && authority.repositoryKey.toLowerCase() === "github.com/" + repository.toLowerCase()) {
        return repository;
      }
    },
  });
  if (bootMode === "active-profile") {
    ownerSubscriptions.add(wireSetupProposals(registry, service, () => localFactoryOwner(federationRuntime, factoryLeaseHeld), factoryProfileOwner));
  }
  factoryConditionalMergeRef = wireOwnerFactoryTools({
    factoryLeaseHeld,
    readPublicationAuthority: launchAuthority.readPublicationAuthority,
    readRiskAutomation: launchAuthority.readRiskAutomation,
    reserveSpend: launchAuthority.reserveSpend,
    host,
    registry,
    service,
    settings,
    federationRuntime,
    decisionHandler,
    factoryAutopilot,
    getDeliveryLoop: () => factoryDeliveryLoop,
    readFleet: async (repositoryKey) => await factoryFleet.snapshot([repositoryKey]),
    mcpGateway,
    factoryAutopilotLanding: factoryAutopilotLandingRef,
    recordTerminalPrLifecycle,
    ownerSubscriptions,
  }).conditionalMerge;
  const launch = createFactoryLaunchOwner({
    registry,
    react: request => service.mutateThreadReactions(request),
    evidenceDir: path.join(resolveActiveProfileDir(), "state", "factory-launch"),
    authority: launchAuthority,
    readSetup: readLaunchSetup,
    publication: service.factoryLaunchPublicationPorts(),
    observePublication: async publication => {
      if (!factoryConditionalMergeRef) throw new Error("The pull request is published. Factory cannot observe its merge yet.");
      return factoryConditionalMergeRef.observePublication(publication);
    },
  });
  ownerSubscriptions.add(service.installFactoryLaunchRecovery({
    readAutomation: launchAuthority.readAutomation,
    readRecoveryHolds: launchAuthority.readRecoveryHolds,
    reserveSpend: launchAuthority.reserveSpend,
    classify: createRecoveryClassifier(decisionHandler, settings, launchAuthority.reserveSpend),
    verify: launch.verifyRecovery,
    push: input => pushFactoryLaunchHead(input),
  }));
  registry.factoryUxAccepted = launch.uxAccepted;
  ownerSubscriptions.add(() => { registry.factoryUxAccepted = undefined; });
  service.installFactoryLaunchOwner({ ...launch.scheduler, beginBoardSweep: () => boardChecks.beginLaunch() });
  const researchEnabled = () => getDesktopSettingsService().resolveResearchEnabled?.() === true;
  const readReadyDecisionProviders = async () =>
    readyDecisionProviders(await readDecisionProvidersReadiness(getDesktopSettingsService()));
  const research = initializeResearchRuntime({
    enabled: researchEnabled,
    ...createResearchOwnerIdentity(),
    onError: (error) => mainLog.warn("research operation failed", { error: String(error) }),
    changed: (change) => {
      for (const target of rendererSubscribers(RESEARCH_CHANGED_EVENT_CHANNEL)) {
        try { target.send(RESEARCH_CHANGED_EVENT_CHANNEL, change); }
        catch (error) { mainLog.warn("research view notification failed", { error: String(error) }); }
      }
      void registry.publishLocalEvent({
        backend: change.backend,
        notification: { method: "thread/research/changed", params: change },
      });
    },
    readyDecisionProviders: readReadyDecisionProviders,
    cancelDecisionBatches: async (thread, reason, options) => {
      await getOpenAIDecisionsRail()?.cancelThreadBatches(thread, reason, options);
    },
    hasActiveBackgroundDecisionBatch: (thread, runId) =>
      getOpenAIDecisionsRail()?.hasActiveBackgroundBatch(thread, runId) === true,
    ...createResearchRegistryPorts(registry),
  });
  researchServiceRef = research;
  ownerSubscriptions.add(bindResearchRegistry(registry, research, researchEnabled, {
    isReady: async () => (await readReadyDecisionProviders()).length > 0,
    readBoardDecisions: async (actor, runId) => {
      const readiness = await readDecisionProvidersReadiness(getDesktopSettingsService());
      const providers = readyDecisionProviders(readiness);
      const rail = getOpenAIDecisionsRail();
      const ctx = research.runParticipants(runId, actor);
      if (!rail || !ctx) return { readyProviders: providers };
      const snapshot = await rail.researchRunDecisionsSnapshot(ctx, readiness);
      return {
        readyProviders: providers,
        runDecisions: snapshot.decisions.length,
        runBatches: snapshot.batches.length,
        activeBatches: snapshot.batches.filter((batch) => batch.state === "queued" || batch.state === "running").length,
      };
    },
  }));
  // Telemetry export applies on save, and on a hand edit of [observability].
  ownerSubscriptions.add(getDesktopConfigStore().subscribe(["observability"], () => {
    federationRuntime.refreshObservabilitySettings();
  }));
  let researchWasEnabled = researchEnabled();
  ownerSubscriptions.add(getDesktopConfigStore().subscribe(["experimental"], () => {
    const next = researchEnabled();
    const stop = researchWasEnabled && !next;
    researchWasEnabled = next;
    if (stop) void research.stopOwnedRuns("Research runs were disabled in Experimental settings").catch((error) => mainLog.warn("research disable cancellation failed", { error: String(error) }));
  }));
  // Injected rather than owned by the registry: the federation runtime
  // already imports the registry, so the reverse import would be a cycle.
  const federationAgentToolOptions = {
    targetStore: getDesktopOverlayStore(),
    resolveCallerExecutionMode: async (context: PwrAgentFederationContext) =>
      await getDesktopBackendRegistry().resolveAgentCallerExecutionMode(context),
    resolveMessageOrigin: (context: PwrAgentFederationContext) =>
      getDesktopBackendRegistry().buildAgentFederationMessageOrigin(context),
    placementDenial: (context: PwrAgentFederationContext, args: CreateInstanceThreadToolArgs, origin: AppServerThreadMessageOrigin) =>
      getDesktopBackendRegistry().agentFederationPlacementDenial(context, args, origin),
    prepareRemoteAgentFiles: (context: PwrAgentFederationContext, files: NonNullable<CreateInstanceThreadToolArgs["attachments"]>) =>
      getDesktopBackendRegistry().prepareRemoteAgentFiles(context, files),
    stageAgentFiles: async (context: PwrAgentFederationContext, files: NonNullable<CreateInstanceThreadToolArgs["attachments"]>) =>
      (await getDesktopBackendRegistry().stageAgentFiles(context, files)).manifest,
    resolveSourceTurnAttachments: (context: PwrAgentFederationContext) => {
      const turnId = context.turnId?.trim();
      return turnId
        ? getDesktopBackendRegistry().getTurnInputAttachments({
            backend: context.backend,
            threadId: context.threadId,
            turnId,
          })
        : [];
    },
    onRemoteChildMounted: async ({
      backend,
      instanceId,
      threadId,
      updatedParentOrders,
    }: {
      backend: CreateInstanceThreadResult["backend"];
      instanceId: string;
      threadId: string;
      updatedParentOrders?: Array<{
        backend: PwrAgentFederationContext["backend"];
        parentThreadId: string;
      }>;
    }) => {
      for (const parent of updatedParentOrders ?? []) {
        await getDesktopBackendRegistry().publishLocalEvent({
          backend: parent.backend,
          notification: {
            method: "thread/subthreadOrder/updated",
            params: { parentThreadId: parent.parentThreadId },
          },
        });
      }
      await getDesktopBackendRegistry().publishLocalEvent({
        backend,
        notification: {
          method: "navigation/remoteThreadPins/changed",
          params: { instanceId, threadId, pinned: true },
        },
      });
    },
    onLaunchedThreadRecorded: async ({
      backend,
      threadId,
      launchId,
    }: {
      backend: PwrAgentFederationContext["backend"];
      threadId: string;
      launchId: string;
    }) => {
      await getDesktopBackendRegistry().publishLocalEvent({
        backend,
        notification: {
          method: "thread/launchedThreads/updated",
          params: { threadId, launchId },
        },
      });
    },
  };
  const federationAgentToolsHandler =
    createFederationAgentToolsHandler(federationAgentToolOptions);
  getDesktopBackendRegistry().setPwrAgentFederationHandler(
    federationAgentToolsHandler,
  );
  // A thread handoff_task creates here is mounted on the viewers whose input
  // the calling turn carried, as create_instance_thread's threads are.
  getDesktopBackendRegistry().setAgentCreatedThreadObserver((turn, created) => {
    void federationRuntime.mountCreatedThreadOnTurnViewers({ turn, created });
  });
  // The same tools, for the Star Map [+] intake agent — built per intake
  // rather than once, because two of its options are properties of the one
  // request rather than of the machine:
  //
  // - `resolveMessageOrigin`: the intake's calling thread is an ephemeral
  //   turn that dissolves the moment it finishes, so crediting it as the
  //   created thread's `sourceThread` would leave a ThreadChip linking to
  //   nothing. An intake thread was asked for by the operator through
  //   PwrAgent, which is what the dialog recorded before there was an agent
  //   in the loop.
  // - `resolveSourceTurnAttachments`: the shared resolver looks the calling
  //   thread's turn up in the registry, and an ephemeral helper turn is not
  //   in it — so it returns nothing and the operator's pasted screenshots
  //   never reach the thread they described. The intake's staged
  //   attachments are handed in directly instead.
  // - `resolveCallerExecutionMode`: the helper turn has no thread whose
  //   access it could pass on. The intake agent may name Default Access.
  //   If it leaves the choice to the operator's launch defaults, use those.
  getDesktopBackendRegistry().setStarMapIntakeFederationHandlerFactory(
    (attachments) =>
      createFederationAgentToolsHandler({
        ...federationAgentToolOptions,
        resolveMessageOrigin: () => ({ kind: "pwragent" }),
        placementDenial: undefined,
        operatorProjectDefaults: true,
        resolveSourceTurnAttachments: () => attachments,
        resolveCallerExecutionMode: () => "default",
      }),
  );
  getDesktopBackendRegistry().setFederatedThreadMessageHandler(
    createFederatedThreadMessageHandler({
      targetStore: getDesktopOverlayStore(),
    }),
  );
  getDesktopBackendRegistry().setLocalFederationInstanceId(
    () => federationRuntime.knownLocalInstanceId(),
  );
  getDesktopBackendRegistry().setFederatedThreadInspectionHandler(
    createFederatedThreadInspectionHandler({
      targetStore: getDesktopOverlayStore(),
    }),
  );
  getDesktopBackendRegistry().setFederatedThreadMutationHandler(
    createFederatedThreadMutationHandler({
      targetStore: getDesktopOverlayStore(),
    }),
  );
  getDesktopBackendRegistry().setFederatedThreadReactionsHandler(
    createFederatedThreadReactionsHandler({
      targetStore: getDesktopOverlayStore(),
    }),
  );
  getDesktopBackendRegistry().setFederatedThreadControlHandler(
    createFederatedThreadControlHandler({
      targetStore: getDesktopOverlayStore(),
    }),
  );
  // The app's own paths, so an Agent's archive also ungroups the thread's
  // children on other instances, and its pins and read marks reach every
  // window the way a click does.
  getDesktopBackendRegistry().setAgentThreadActions({
    markProjectRead: async (args) => await markAgentProjectRead(federationRuntime, args),
    archiveThread: async (request) =>
      await appServerService.archiveThread(request),
    setThreadPin: async (request) =>
      await appServerService.setThreadPin(request),
    markThreadSeen: async (request) =>
      await appServerService.markThreadSeen(request),
    setThreadParent: async (request) =>
      await appServerService.setThreadParent(request),
    setThreadSettled: async (request) =>
      await appServerService.setThreadSettled(request),
    setThreadsSettled: async (request) =>
      await appServerService.setThreadsSettled(request),
    setThreadsPin: async (request) =>
      await appServerService.setThreadsPin(request),
    markThreadsSeen: async (request) =>
      await appServerService.markThreadsSeen(request),
    mutateThreadReactions: async (request) =>
      await appServerService.mutateThreadReactions(request),
  });

  wireAppServerOwnerServices(boardChecks);
  wireOwnerRendererEvents();
  const messagingRuntime = initializeDesktopMessagingRuntime(
    (options) => loadDesktopMessagingConfigFromSettings(
      getDesktopSettingsService(),
      process.env,
      options,
    ),
    () => config.read("messaging").toolUpdateMode ?? DEFAULT_DEVELOPMENT_WORKING_UPDATES_MODE,
  );

  getDesktopBackendRegistry().setMessagingArchiveCleaner({
    requestBindingRevokeAllForThread: (request) =>
      messagingRuntime.requestBindingRevokeAllForThread(request),
    requestBindingRevokeAllForThreads: (request) =>
      messagingRuntime.requestBindingRevokeAllForThreads(request),
  });
  getDesktopBackendRegistry().setMessagingAgentToolService(messagingRuntime);
  if (bootMode === "active-profile") registry.setMessagingWorkingUpdatesSettings(settings);
  wireOwnerMessagingServices(messagingRuntime);
  // Quitting releases the messaging lease before the runtime has stopped.
  ownerSubscriptions.add(() => messagingRuntime.endStartRetries());
  if (host.updates.subscribeToNotices && bootMode === "active-profile") {
    ownerSubscriptions.add(wireMessagingAppUpdates({ host, registry, messagingRuntime,
      subscribe: host.updates.subscribeToNotices, readMachine: () => config.read("federation").instanceLabel }));
  }


  if (bootMode === "active-profile") {
    const registry = getDesktopBackendRegistry();
    void removeRetiredCiArtifactStore();
    await runStartupStorageMaintenance({
      storage: getDesktopStorageMaintenanceStorage(),
      existingDatabase: hadExistingAppStateDatabase(),
      onboardingCompleted: getDesktopConfigStore().read("onboarding").completed === true,
      diagnosticCaptureRetentionHours: readDiagnosticRetentionHours(),
      toolWarningPercent: config.read("general").settings.toolOutputAlerts?.repeatedLargeOutputMinimumPercent,
      discover: async () => {
        // Discovery is normally started after the main window appears. This
        // earlier consumer must start it and await only Codex readiness.
        startStartupSettingsDiscovery(issueProviderDiscoveryPermit("startup"));
        await getDesktopSettingsService().resolveCodexCommand();
        const [archived, active] = await Promise.all([
          registry.listThreads({ callerReason: "archive-cleanup", archived: true, forceRefresh: true, enrichDirectories: false, skipArchivedMetadataRefresh: true }),
          registry.listThreads({ callerReason: "archive-cleanup", archived: false, forceRefresh: true, enrichDirectories: false }),
        ]);
        return {
          archived: archived.map((thread) => ({ backend: thread.source, threadId: thread.id, archivedAt: thread.archivedAt })),
          active: active.map((thread) => ({ backend: thread.source, threadId: thread.id })),
        };
      },
    });
  }

  if (ownerShutdownStarted) throw new Error("Owner startup was cancelled by shutdown.");
  const autoCompaction = createRegistryAutoCompactionMonitor({
    registry,
    resolveSavedRules: () => getDesktopSettingsService().resolveAutoCompactionRules(),
    log: mainLog,
  });
  registry.setThreadAutoCompactionReader((backend, threadId) => autoCompaction.readStatus(backend, threadId));
  getDesktopAppServerService().setThreadDependencyWaitRegisteredHook((target) => {
    autoCompaction.notePendingWait(target);
  });
  ownerSubscriptions.add(() => {
    getDesktopAppServerService().setThreadDependencyWaitRegisteredHook(undefined);
    registry.setThreadAutoCompactionReader(undefined);
    autoCompaction.dispose();
  });
  const turnRecovery = createRegistryTurnRecoveryController({
    registry,
    resolveSettings: () => getDesktopSettingsService().resolveTurnRecoverySettings(),
    log: mainLog,
  });
  registry.setThreadTurnRecoveryReader((backend, threadId) => turnRecovery.readStatus(backend, threadId));
  registry.setThreadTurnRecoveryController((request) => turnRecovery.control(request));
  registry.setThreadTurnRecoveryOperatorActivityHook((identity) => turnRecovery.observeOperatorActivity(identity));
  ownerSubscriptions.add(() => {
    registry.setThreadTurnRecoveryReader(undefined);
    registry.setThreadTurnRecoveryController(undefined);
    registry.setThreadTurnRecoveryOperatorActivityHook(undefined);
    turnRecovery.dispose();
  });
  const queues = startOwnerQueues(federationRuntime, {
    registry,
    readDefaultMergeMethod: () => settings.resolveDefaultMergeMethod(),
    readReviewStackHold: (review, observation) => getDesktopAppServerService().automationStackHold(review, observation),
    canonicalizePrKey: (key) => getDesktopAppServerService().reviewPullRequestLookup.aliases.canonicalizeKey(key),
    registerContinueAfter: async ({ backend, threadId, continueAfter }) => {
      await getDesktopAppServerService().manageThreadDependencies({
        action: "create",
        backend,
        threadId,
        ...continueAfter,
      }, undefined, "operator");
    },
    // Clicking a card approves the mode it shows, so these handlers skip the agent access ceiling.
    federation: createFederationAgentToolsHandler({ ...federationAgentToolOptions, operatorApproved: true }),
    federationWithOrigin: (messageOrigin: AppServerThreadMessageOrigin, cyberAccessProgram) => createFederationAgentToolsHandler({
      ...federationAgentToolOptions, operatorApproved: true, cyberAccessProgram, resolveMessageOrigin: () => messageOrigin,
    }),
  });
  ownerSubscriptions.add(registry.onEvent((event) => {
    if (changesOperatorQueueMounts(event)) {
      queues.events.emit("operatorRequestsChanged", { reason: "questions", mountsChanged: true });
    }
  }));
  const onThreadTodosChanged = (event: ThreadTodosChangedEvent) => {
    void messagingRuntime.handleThreadTodosChanged(event);
  };
  queues.events.on("threadTodosChanged", onThreadTodosChanged);
  ownerSubscriptions.add(() => {
    queues.events.off("threadTodosChanged", onThreadTodosChanged);
  });
  // The prewarm starts after the shell creates its window. Admit saved
  // navigation before owner metadata or a window can start a live listing.
  if (bootMode === "active-profile" && config.read("onboarding").completed) registry.markStartupProviderRefreshPending();
  void startAppServerOwnerNavigation().catch((error) => {
    mainLog.warn("failed to initialize owner navigation metadata", { error: String(error) });
  });
  scheduledActions.start();
  // Compacts threads past their model's auto-compaction threshold.
  autoCompaction.start();
  // Schedules opt-in rate-limit continuations and bounded transient-error retries.
  turnRecovery.start();
  // Windows read the status once at load; this tells them when another
  // instance on the profile takes or hands back scheduled automations.
  ownerSubscriptions.add(automations.onSchedulingStatusChanged((status) => {
    for (const target of rendererSubscribers(AUTOMATIONS_SCHEDULING_STATUS_EVENT_CHANNEL)) {
      if (!target.isDestroyed()) target.send(AUTOMATIONS_SCHEDULING_STATUS_EVENT_CHANNEL, status);
    }
  }));
  automations.start();

  // Transcript images from PwrSnap are read through the MCP session that
  // returned them. With the gateway off there is no such session.
  setPwrSnapMediaReader(async (request) =>
    getDesktopSettingsService().resolveMcpGatewayEnabled()
      ? await getMcpConnectionGatewayService().readPwrSnapMediaResource(request)
      : { ok: false, reason: "session-ended" });

  // Only pre-start the bridge for a profile that actually uses it. Settings
  // still reaches the gateway on demand, so turning the switch back on does
  // not require a restart.
  if (
    bootMode === "active-profile"
    && getDesktopSettingsService().resolveMcpGatewayEnabled()
  ) {
    void getMcpConnectionGatewayService().start().catch((error) => {
      mainLog.error("MCP connection gateway failed during startup", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  ownerSubscriptions.add(subscribeFederationConfig(
    getDesktopConfigStore(),
    federationRuntime,
    (error) => {
      mainLog.error("federation runtime config refresh failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    },
  ));
  ownerSubscriptions.add(getDesktopConfigStore().subscribeCodexModelProviders(() => {
    if (settings.resolveOutpostModelProxies().some((proxy) => proxy.codexProviderId)) {
      void getExistingDesktopFederationRuntime()?.reconcileOutpostModelProxies()
        .catch(() => mainLog.warn("Could not refresh linked Outpost proxies"));
    }
  }));
  if (typeof settings.onOutpostModelProxySecretsChanged === "function") {
    ownerSubscriptions.add(settings.onOutpostModelProxySecretsChanged(() => {
      void getExistingDesktopFederationRuntime()
        ?.reconcileOutpostModelProxies()
        .catch((error) => {
          mainLog.error("outpost model proxy refresh failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }));
  }

  void federationRuntime.restart().catch((error) => {
    mainLog.error("federation runtime failed during startup", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  const fingerprintMessagingLifecycleConfig = () => {
    // Controllers read this default from the current config snapshot.
    const { toolUpdateMode: _toolUpdateMode, ...messaging } = config.read("messaging");
    return JSON.stringify({
      messaging,
      pdfAnalysisEnabled: config.read("general").settings.pdfAnalysisEnabled ?? true,
    });
  };
  let messagingConfigFingerprint = fingerprintMessagingLifecycleConfig();
  ownerSubscriptions.add(getDesktopConfigStore().subscribe(
    ["general", "messaging"],
    () => {
      const nextFingerprint = fingerprintMessagingLifecycleConfig();
      if (nextFingerprint === messagingConfigFingerprint) {
        return;
      }
      messagingConfigFingerprint = nextFingerprint;
      const runtimeOverride = resolveRuntimeMessagingOverride();
      void getRuntimeMessagingLeaseCoordinator()
        .applyLatestConfig(
          messagingRuntime,
          (options) =>
            loadDesktopMessagingConfigFromSettings(
              getDesktopSettingsService(),
              process.env,
              options,
            ),
          {
            allowStart:
              !runtimeOverride.disabled || messagingRuntime.isEnabled(),
            logStartupEligibility: true,
          },
        )
        .catch((error) => {
          mainLog.error("messaging runtime config refresh failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
    },
  ));
  const messagingOverride = resolveRuntimeMessagingOverride();
  if (messagingOverride.disabled) {
    mainLog.info("messaging runtime disabled for this app instance", {
      reason: messagingOverride.reason,
    });
    void getRuntimeMessagingLeaseCoordinator()
      .start(messagingRuntime, (options) =>
        loadDesktopMessagingConfigFromSettings(
          getDesktopSettingsService(),
          process.env,
          options,
        ),
      )
      .catch((error) => {
        mainLog.error("messaging runtime lease recording failed during startup", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  } else {
    void getRuntimeMessagingLeaseCoordinator()
      .start(messagingRuntime, (options) =>
        loadDesktopMessagingConfigFromSettings(
          getDesktopSettingsService(),
          process.env,
          options,
        ),
      )
      .catch((error) => {
        mainLog.error("messaging runtime failed during background startup", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  if (bootMode === "active-profile") registry.scheduleTokenMiserLegacyCleanup();

  const factoryWorkItemDag = factoryOperator ? createFactoryWorkItemDagStorage() : undefined;

  factoryDeliveryLoop = factoryOperator ? (() => {
    const linearClient = createFactoryDeliveryLoopLinearClient({
      listConnections: async () => await mcpGateway.listConnections({ cachedLocalStatus: true }),
      openSession: async (params) => await mcpGateway.openPwrAgentToolSession(params),
    });
    // Jira and Confluence reach Factory only through an operator-configured
    // Atlassian Rovo MCP connection on PwrAgent's MCP gateway.
    const atlassianClient = createFactoryAtlassianClient({
      listConnections: async () => await mcpGateway.listConnections({ cachedLocalStatus: true }),
      openSession: async (params) => await mcpGateway.openPwrAgentToolSession(params),
    });
    const resolveGithubRepository = async (projectKey: string) => {
      const projectDir = projectDirFromKey(projectKey);
      if (!projectDir) return undefined;
      const origin = await resolveGitHubRepoForDirectory(projectDir);
      if (!origin) return undefined;
      const forgeHosts = getForgeHostRegistry();
      if (
        forgeHosts.resolveHostKind(origin.host) !== "github"
        || !forgeHosts.isHostEnabled("github", origin.host)
      ) {
        return undefined;
      }
      return {
        provider: "github" as const,
        host: origin.host,
        owner: origin.owner,
        repo: origin.repo,
      };
    };
    const githubClient = createFactoryDeliveryLoopGithubClient({
      requestGithub: (...args) => service.getForgeCiClient().requestGithub(...args),
      isGithubEnabled: () => settings.isForgeEnabled("github"),
      resolveRepository: resolveGithubRepository,
      requireAutoMergeOwner: () => factoryProfileOwner.require(),
    });
    const localTracker = createLocalFactoryTracker({
      listTodos: () => getThreadTodoService().list({ status: "all" }),
      resolveRepositoryKeys: async (projectKey) => {
        const repo = await resolveGithubRepository(projectKey);
        if (!repo) return undefined;
        return new Set([
          `${repo.host}/${repo.owner}/${repo.repo}`.toLowerCase(),
          `${repo.owner}/${repo.repo}`.toLowerCase(),
        ]);
      },
      onTransition: async ({ source, sourceTodoId, nextState }) => {
        if (source !== "local_todo" || !sourceTodoId || nextState !== "done") return;
        try {
          getThreadTodoService().resolve({
            id: sourceTodoId,
            status: "done",
            allowOpenItems: true,
          });
        } catch {
          // Ignore already-resolved or missing to-do cards.
        }
      },
    });
    const githubTracker = createGithubFactoryTracker({
      requestGithub: (...args) => service.getForgeCiClient().requestGithub(...args),
      isGithubEnabled: () => settings.isForgeEnabled("github"),
      resolveRepository: resolveGithubRepository,
      resolveDefaultBranch: factoryAutopilot
        ? async (projectKey) => {
          const parsed = await factoryAutopilot.readPolicy(projectKey);
          const ref = parsed.policy.source.ref?.trim();
          if (!ref) return undefined;
          return ref
            .replace(/^refs\/remotes\/origin\//, "")
            .replace(/^refs\/heads\//, "")
            .replace(/^origin\//, "");
        }
        : undefined,
    });
    const linearTracker = createLinearFactoryTracker(linearClient);
    const deliveryLoopStore = createFactoryDeliveryLoopStorage();
    if (factoryAutopilot) {
      ownerSubscriptions.add(installFactoryBoardSource({
        checks: boardChecks,
        lease: () => factoryLeaseHeld() ? factoryProfileOwner.leaseId : undefined,
        activeTurnId: thread => registry.context.turnState.activeTurnIdForThread(thread),
        config: () => config.read("factory"),
        polling: key => settings.isForgeEnabled("github") && service.factoryAllowsBackgroundPolling(key),
        delivery: key => deliveryLoopStore.readConfig(key),
        runs: (key, limit) => factoryAutopilot.engine.listRuns(key, limit),
      }));
    }
    const { pool, recoverPool, unsubscribe } = wireFactoryWorktreePool({
      registry, deliveryLoopStore,
      leaseHeld: factoryLeaseHeld,
      readRepoPolicy: factoryAutopilot ? (projectKey) => factoryAutopilot.readPolicy(projectKey) : undefined,
      readDeliveryRemote: (projectKey) => service.resolveFactoryDeliveryRemoteName(projectKey),
    });
    ownerSubscriptions.add(unsubscribe);
    void recoverPool();
    const deliveryLoopPlacement = createFactoryFederationPlacementService({
      localIdentity: () => {
        const fedCfg = config.read("federation");
        const instanceLabel = fedCfg.instanceLabel?.trim() || resolveDeliveryLoopHostLabel() || "This machine";
        const localPlacement = typeof federationRuntime.localPlacementHostInfo === "function"
          ? federationRuntime.localPlacementHostInfo()
          : {
            instanceId: federationRuntime.localFederationInstanceId(),
            isOutpost: false,
            effectiveRole: "full" as const,
            isContainedOutpost: false,
            isAlwaysOn: false,
            isInteractive: true,
          };
        return {
          ...localPlacement,
          instanceLabel,
        };
      },
      resolveRepositoryKey: async (projectKey) => {
        const repo = await resolveGithubRepository(projectKey);
        if (!repo) return undefined;
        return `${repo.host}/${repo.owner}/${repo.repo}`.toLowerCase();
      },
      evaluateRefineryAuthority: async (projectKey) =>
        await service.evaluateLocalFactoryRefineryAuthority(projectKey, {
          leaseHeld: factoryLeaseHeld(),
        }),
      readDeliveryLoopConfig: (projectKey) => deliveryLoopStore.readConfig(projectKey),
      listPersistedIssues: (projectKey) => deliveryLoopStore.listIssues(projectKey),
      listPlacementPeers: () => (
        typeof federationRuntime.listFactoryPlacementPeers === "function"
          ? federationRuntime.listFactoryPlacementPeers()
          : []
      ),
      discoverPeerProject: async (instanceId, repositoryKey) => {
        const backend = federationRuntime.remoteBackend({ scope: "remote", instanceId });
        if (!backend.listFactoryPeerProjects) throw new FactoryPeerUnsupportedError();
        const response = await backend.listFactoryPeerProjects({ includeUntracked: true });
        const normalizedTarget = repositoryKey.toLowerCase();
        const matched = response.projects.filter(
          (project) => (project.repositoryKey ?? "").toLowerCase() === normalizedTarget,
        );
        if (matched.length === 0) return undefined;
        const preferred = matched.find((project) => project.tracked) ?? matched[0]!;
        return { ownerProjectKey: preferred.ownerProjectKey };
      },
      probePeerLoadStatus: async (instanceId) => {
        const backend = federationRuntime.remoteBackend({ scope: "remote", instanceId });
        if (!backend.getLoadStatus) return undefined;
        return factoryPeerLoad(await backend.getLoadStatus());
      },
      probeLocalLoadStatus: async () => factoryPeerLoad(await collectFederationLoadStatus()),
      readLocalAvailability: () => factoryFleet.localAvailability(),
      peerAvailabilityFor: placementAvailability(factoryFleet),
      projectMembers: (repositoryKey) => factoryFleet.projectMembers(repositoryKey),
      localEnrolled: () => factoryFleet.localEnrolled(),
      ...(resourceCheckouts ? {
        factoryCpu: {
          resource: (machineId) => resourceCheckouts.factoryCpuResource(machineId),
          perform: (request) => resourceCheckouts.factoryCpu(request),
        },
      } : {}),
      dispatchLocal: async ({
        projectKey,
        projectDir,
        workMode,
        prompt,
        issue,
        existingThreadId,
        existingWorktreePath,
      }) => await dispatchOrReuseDeliveryLoopThread({
        workMode,
        prompt,
        ...(issue.branchName ? { branchName: issue.branchName } : {}),
        ...(existingThreadId ? { existingThreadId } : {}),
        ...(existingWorktreePath ? { existingWorktreePath } : {}),
        requireExistingThread: workMode === "worktree" && issue.adoptedThread === true,
        readBoundWorktree: async () => {
          await recoverPool();
          const bound = pool.boundLease(projectKey, issue.id);
          return bound?.threadId ? { threadId: bound.threadId, worktreePath: bound.path } : undefined;
        },
        hostLabel: resolveDeliveryLoopHostLabel(),
        assertAutomationAllowed: (provider) => {
          assertDesktopProviderAutomationAllowed({
            provider,
            callerOrigin: "factory",
          });
        },
        getThreadArchivedInMemory: (ref) => registry.getThreadInfo(ref)?.archived,
        getThreadOverlayArchiveOrLock: async (ref) => {
          const overlay = await getDesktopOverlayStore().getThreadOverlayState(ref);
          return {
            archived: overlay?.archiveRetentionStartedAt !== undefined
              || overlay?.archiveTombstonedAt !== undefined,
            locked: Boolean(overlay?.lock),
          };
        },
        hasActiveTurn: (ref) => Boolean(registry.context.turnState.activeTurnIdForThread(ref)),
        submitTurnIfIdle: async ({ backend, threadId, prompt: turnPrompt }) => {
          if (workMode === "worktree" && issue.adoptedThread) {
            const cwd = await registry.resolveThreadWorkspaceCwd(backend, threadId);
            if (!cwd || normalizeWorktreePathForComparison(cwd)
              !== normalizeWorktreePathForComparison(existingWorktreePath ?? projectDir)) {
              throw new Error("The adopted thread is no longer using its Factory checkout.");
            }
          }
          factoryProfileOwner.require();
          return await registry.submitTurnIfIdle({
            routing: { callerKind: "factory", stepKind: "factory_dispatch", role: "builder", projectKey },
            backend,
            threadId,
            input: [{ type: "text", text: turnPrompt }],
            canAdmit: factoryLeaseHeld,
            origin: "automation",
            messageOrigin: { kind: "automation" },
          });
        },
        probeThreadExists: async (ref) => {
          try {
            await registry.readThread({
              ...ref,
              includeTurns: false,
              limit: 0,
              countsAsActivity: false,
              allowProviderWake: false,
              preserveAutomaticArchive: true,
            });
            return true;
          } catch {
            return false;
          }
        },
        resolveNewBackend: async () => await dispatchBackend(projectKey),
        startThread: async ({ backend, workMode: startWorkMode, branchName }) => {
          let factoryCheckout: Awaited<ReturnType<typeof pool.claim>>;
          if (startWorkMode === "worktree") {
            await recoverPool();
            const previous = existingThreadId ?? pool.boundLease(projectKey, issue.id)?.threadId;
            if (previous) await pool.finishThread(projectKey, previous);
            factoryCheckout = await pool.claim({
              projectKey, issueId: issue.id, branch: branchName ?? factoryPoolBranchName(issue.key, issue.id), backend,
            });
          }
          let started: Awaited<ReturnType<typeof registry.startThread>>;
          try {
            factoryProfileOwner.require();
            started = await registry.startThread({
              backend,
              cwd: projectDir,
              directoryKey: projectKey,
              workMode: startWorkMode,
              ...(factoryCheckout ? { factoryCheckout } : {}),
              ...(startWorkMode === "worktree"
                ? {
                  requiredWorkMode: "worktree" as const,
                  ...(branchName ? { branchName } : {}),
                }
                : {}),
            });
          } catch (error) {
            await factoryCheckout?.workspace.rollback?.();
            throw error;
          }
          const worktreePath = startWorkMode === "worktree"
            ? factoryCheckout?.workspace.cwd ?? registry.getCachedThreadSummary({ backend, threadId: started.threadId })
              ?.linkedDirectories
              .find((dir) => dir.kind === "worktree" && dir.worktreePath)
              ?.worktreePath
            : undefined;
          return {
            threadId: started.threadId,
            ...(worktreePath ? { worktreePath } : {}),
          };
        },
      }),
      dispatchRemote: createFactoryRemoteDispatch({
        remote: (instanceId) => federationRuntime.remoteBackend({ scope: "remote", instanceId }),
        directoryFromKey: projectDirFromKey,
        resolveNewBackend: async (projectKey) => await dispatchBackend(projectKey),
        requireLease: () => factoryProfileOwner.require(),
      }),
      dispatchIntents: createFactoryDispatchIntentStorage(),
      workHolders: factoryFleet.workHolders,
      findHeldThread: async (repositoryKey, workItemKey) => await findHeldFactoryThread?.(repositoryKey, workItemKey),
      settleRemoteDispatch: async (instanceId, dispatchKey) =>
        await federationRuntime.remoteBackend({ scope: "remote", instanceId })
          .dispatchFactoryPeerThread({ operation: "settle", dispatchKey }),
      readLocalTaskStatus: async (taskId, readOpts) => {
        const ref = parseThreadUrl(taskId);
        const backend = ref?.backend ?? "codex";
        const threadId = ref?.threadId ?? taskId;
        // O(1) in-memory active-turn check avoids replaying full thread transcripts
        // on every tick while a builder, fixer, reviewer, or pre-flight turn is running.
        if (registry.context.turnState.activeTurnIdForThread({ backend, threadId })) {
          return { taskId, status: "running" };
        }
        const response = await registry.readThread({
          backend,
          threadId,
          countsAsActivity: false,
          allowProviderWake: false,
          preserveAutomaticArchive: true,
        });
        return observeThreadAsDeliveryLoopTaskStatus(taskId, response, readOpts);
      },
      readRemoteTaskStatus: async (instanceId, taskId, readOpts) => {
        const ref = parseThreadUrl(taskId);
        const backend = ref?.backend ?? "codex";
        const threadId = ref?.threadId ?? taskId;
        const remote = federationRuntime.remoteBackend({ scope: "remote", instanceId });
        const response = await remote.readThread({
          backend,
          threadId,
          countsAsActivity: false,
          allowProviderWake: false,
        });
        return observeThreadAsDeliveryLoopTaskStatus(taskId, response, readOpts);
      },
      interruptLocalThread: async ({ threadId: taskRef }) => {
        const ref = parseThreadUrl(taskRef);
        const backend = ref?.backend ?? "codex";
        const threadId = ref?.threadId ?? taskRef;
        const activeTurnId = registry.context.turnState.activeTurnIdForThread({ backend, threadId });
        if (!activeTurnId) return;
        await registry.interruptTurn({ backend, threadId, turnId: activeTurnId });
      },
      interruptRemoteThread: async ({ instanceId, threadId: taskRef }) => {
        const ref = parseThreadUrl(taskRef);
        const backend = ref?.backend ?? "codex";
        const threadId = ref?.threadId ?? taskRef;
        const remote = federationRuntime.remoteBackend({ scope: "remote", instanceId });
        const active = await remote.resolveActiveTurn({ backend, threadId });
        if (!active.turnId) return;
        await remote.interruptTurn({ backend, threadId, turnId: active.turnId });
      },
      cleanupLocalWorktree: async ({ projectKey, threadId: taskRef }) => {
        await recoverPool();
        if (await pool.finishThread(projectKey, taskRef)) return;
        const ref = parseThreadUrl(taskRef);
        const backend = ref?.backend ?? "codex";
        const threadId = ref?.threadId ?? taskRef;
        // Archive cleans up only non-primary managed worktrees after snapshotting.
        await registry.archiveThread({ backend, threadId });
      },
      cleanupRemoteWorktree: async ({ instanceId, threadId: taskRef }) => {
        const ref = parseThreadUrl(taskRef);
        const backend = ref?.backend ?? "codex";
        const threadId = ref?.threadId ?? taskRef;
        const remote = federationRuntime.remoteBackend({ scope: "remote", instanceId });
        await remote.archiveThread({ backend, threadId });
      },
    });
    const deliveryLoopTriager = createDeliveryLoopIntakeTriager({
      askJev: createSystemOneJevTriageClient(async () => {
        if (isDecisionProviderEnabled(settings, "local")) {
          const localTarget = await readSystemOneTarget(settings, "local");
          if (localTarget) return localTarget;
        }
        if (isDecisionProviderEnabled(settings, "jev")) {
          const jevTarget = await readSystemOneTarget(settings, "jev");
          if (jevTarget) return jevTarget;
        }
        return undefined;
      }),
    });
    const localOperatorReplyChecker = createCachedOperatorReplyChecker({
      getCachedThreadSummary: (ref) => registry.getCachedThreadSummary(ref),
      readThread: async ({ backend, threadId }) => await registry.readThread({
        backend,
        threadId,
        countsAsActivity: false,
        allowProviderWake: false,
        preserveAutomaticArchive: true,
      }),
    });
    const deliveryLoopWiring = createFactoryDeliveryLoopOwnerWiring({
      trackers: {
        local: localTracker,
        github: githubTracker,
        linear: linearTracker,
      },
      atlassianClient,
      githubClient,
      dagStore: factoryWorkItemDag,
      triageIssue: async ({ issue, existingIssues, specNeededThreshold, context }) =>
        await deliveryLoopTriager.triageIssue({
          issue,
          existingIssues,
          specNeededThreshold,
          ...(context ? { context } : {}),
        }),
      resolveOpenPrAuthority: async (projectKey, policy) => {
        if (!await service.resolveFactoryDeliveryRemoteName(projectKey)) return "local";
        const library = await service.readFactoryWorkflowLibrary();
        const workflow = resolveEffectiveProjectWorkflow(projectKey, library, policy?.workflow);
        return factoryOpenPrAuthority(workflow.steps.find((step) => step.kind === "open_pr"));
      },
      dispatchThread: deliveryLoopPlacement.dispatchThread,
      interruptThread: deliveryLoopPlacement.interruptThread,
      cleanupThreadWorktree: deliveryLoopPlacement.cleanupThreadWorktree,
      readTaskStatus: deliveryLoopPlacement.readTaskStatus,
      checkOperatorReply: async (checkInput) => {
        const parsed = parseThreadUrl(checkInput.threadId);
        const localId = federationRuntime.localFederationInstanceId();
        if (parsed?.instanceId && parsed.instanceId !== localId) {
          const remote = federationRuntime.remoteBackend({ scope: "remote", instanceId: parsed.instanceId });
          const response = await remote.readThread({
            backend: parsed.backend ?? "codex",
            threadId: parsed.threadId,
            countsAsActivity: false,
            allowProviderWake: false,
          });
          return observeOperatorReplyOnThread(
            response,
            checkInput.sinceMs,
            checkInput.blockedAssistantMessageId
              ? { blockedAssistantMessageId: checkInput.blockedAssistantMessageId }
              : undefined,
          );
        }
        return await localOperatorReplyChecker(checkInput);
      },
    });
    const runtime = createFactoryDeliveryLoopRuntime({
      boardChecks,
      store: deliveryLoopStore,
      worktreePool: pool,
      dagStore: factoryWorkItemDag,
      leaseHeld: factoryLeaseHeld,
      requireOwnerLease: () => factoryProfileOwner.require(),
      reserveDispatch: () => leaseManager.reserveFactoryDispatch(),
      localInstanceId: federationRuntime.localFederationInstanceId(),
      evaluateRefineryAuthority: async (projectKey) =>
        await service.evaluateLocalFactoryRefineryAuthority(projectKey, {
          leaseHeld: factoryLeaseHeld(),
        }),
      checkLeaseReality: deliveryLoopPlacement.checkLeaseReality,
      releaseCpuCheckout: deliveryLoopPlacement.releaseCpuCheckout,
      listPlacementHosts: deliveryLoopPlacement.listPlacementHosts,
      readRepoPolicy: factoryAutopilot
        ? async (projectKey) => await factoryAutopilot.readPolicy(projectKey)
        : undefined,
      checkTrackerAvailability: deliveryLoopWiring.checkTrackerAvailability,
      readLinearScopeOptions: (team, signal) => linearClient.readScopeOptions?.(team, signal) ?? Promise.resolve({}),
      readAtlassianScopeOptions: (site, signal) => atlassianClient.readScopeOptions({ ...(site ? { site } : {}), signal }),
      syncProjectIssues: deliveryLoopWiring.syncProjectIssues,
      readRepoThreads: (projectKey) => service.readFactoryDeliveryRepoThreads(
        projectKey,
        config.read("federation").instanceLabel?.trim() || resolveDeliveryLoopHostLabel() || "This machine",
      ),
      ports: {
        ...deliveryLoopWiring.ports,
        armAutoMerge: deliveryLoopWiring.ports.armAutoMerge
          ? async (input) => {
            const refinery = await service.evaluateLocalFactoryRefineryAuthority(input.projectKey, {
              leaseHeld: factoryLeaseHeld(),
            });
            if (!refinery.authorized) {
              throw new Error(refinery.detail);
            }
            return await deliveryLoopWiring.ports.armAutoMerge!(input);
          }
          : undefined,
        // disarmAutoMerge is a fail-safe brake (e.g., when a PR head moves or checks regress)
        // and must never be blocked when this host enters standby or Refinery is disabled.
        disarmAutoMerge: deliveryLoopWiring.ports.disarmAutoMerge,
      },
      onSchedulerError: (projectKey, error) => {
        if (projectKey === "*") boardChecks.invalidate("delivery");
        mainLog.warn("Factory delivery loop scheduled tick failed", {
          projectKey,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });
    activeFactoryDeliveryLoop = runtime;
    ownerSubscriptions.add(() => {
      runtime.stop();
      if (activeFactoryDeliveryLoop === runtime) {
        activeFactoryDeliveryLoop = undefined;
      }
    });
    if (bootMode === "active-profile") {
      runtime.start();
    }
    return runtime;
  })() : undefined;
  if (bootMode === "active-profile") void getManagedConnect().run({ action: "restore" });
  const outpost: OutpostOwner = federationRuntime;
  return {
    isRunning, registry, service, config, settings, embeddings, searchProject, knowledge, managedEmbeddings, federationRuntime: outpost, messagingRuntime,
    mcpGateway, scheduledActions, automations, leaseManager, federationLease, messagingLease,
    queues, resourceCheckouts, factoryAdmission, factoryBranchReview, factoryScaling,
    factoryPublication: factoryCommands?.factoryPublication,
    factoryLanding: factoryCommands?.factoryLanding,
    factoryStanding: factoryCommands?.factoryStanding,
    factoryAutopilot,
    factoryDeliveryLoop,
    factoryFleet: factoryFleetCommands,
    factoryWorkItemDag,
    prewarm: prewarmInitialThreadList,
    onConfigPatchWritten: async (patch: DesktopSettingsConfigPatch) => {
      if (!isRunning()) return;
      // The registry observes the normalized provider domain, including
      // external file replacements. Await the same deduplicated invalidation
      // here so a direct Settings write cannot return ahead of its runtime
      // ownership boundary.
      await registry.synchronizeProviderRuntimeSelections();
      if (!isRunning()) return;
      if (patch.federation !== undefined) {
        // Store subscriptions also cover external config-file edits. Keep
        // direct settings writes awaiting the runtime change, while the
        // Cloudflare ingress switch leaves other peer sessions intact.
        await applyFederationConfigPatch(federationRuntime, patch.federation);
        if (!isRunning()) return;
      }
      if (patch.general?.turnRecovery !== undefined) {
        turnRecovery.observeSettingsChanged(patch.general.turnRecovery);
      }
      if (patch.general?.mcpGatewayEnabled === false) {
        // The switch forbids new bridges on its own, but a session opened
        // while it was on stays authorized until something ends it.
        await getMcpConnectionGatewayService()
          .closeAllUpstreamSessions()
          .catch((error) => {
            mainLog.error("MCP connection gateway failed to close sessions", {
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }
    },
  };
}

function wireMessagingAppUpdates(options: {
  host: OwnerHostServices;
  registry: ReturnType<typeof getDesktopBackendRegistry>;
  messagingRuntime: DesktopMessagingRuntime;
  subscribe: NonNullable<OwnerHostServices["updates"]["subscribeToNotices"]>;
  readMachine(): string | undefined;
}): () => void {
  const { host, registry, messagingRuntime } = options;
  const selectDelivery = (binding: Parameters<DesktopMessagingRuntime["selectAppUpdateNoticeDelivery"]>[0]) =>
    messagingRuntime.selectAppUpdateNoticeDelivery(binding);
  const readMachine = () => options.readMachine();
  const onConnection = (listener: () => void) => messagingRuntime.onPlatformStatus((event) => {
    if (event.kind === "health-changed" && event.health === "enabled") listener();
  });
  const unsubscribe = subscribeAgentUpdateNotices({ subscribe: options.subscribe, selectDelivery, readMachine, onConnection,
    restoreReadyCards: Boolean(host.updates.messagingInstallTarget) });
  const { messagingInstallTarget, messagingInstallBlockerCount } = host.updates;
  if (!messagingInstallTarget || !messagingInstallBlockerCount) return unsubscribe;
  const runtimeId = registry.getAppManagementRuntimeId();
  const blockers = () => messagingInstallBlockerCount() + pendingUpdateBlockingWork()
    + messagingRuntime.countUnsubmittedUpdateBlockingWork();
  const controls = new MessagingAppUpdateControls({
    runtimeId, readTarget: messagingInstallTarget,
    blockerCount: () => Math.max(blockers(), Number(registry.hasDispatchBlockingIdleUpdate())),
    async install({ target, authorize, beforeHandoff }) {
      let busy = false;
      const result = await host.updates.install({
        expectedVersion: target.version,
        requestQuit: (performQuit, beforeQuit) => host.updates.requestQuit({
          source: "update-install", performQuit, authorizeAgent: authorize,
          holdIdleUpdateAdmission: () => {
            const release = blockers() === 0 ? registry.holdAdmissionForIdleUpdate() : undefined;
            busy = !release;
            return release;
          },
          beforeQuit: () => {
            if (!sameTarget(target, messagingInstallTarget())) return false;
            const authorized = beforeQuit?.() ?? false;
            // A Linux package install settles later; once it has, the
            // package is on disk and the handoff must proceed.
            return typeof authorized === "boolean"
              ? authorized && beforeHandoff()
              : authorized.then((ok) => ok && beforeHandoff());
          },
        }),
      });
      return result.status === "restarting" ? "accepted" : busy ? "busy" : "refused";
    },
    saveReceipt: (receipt) => createAppUpdateNoticeStore().saveRestartReceipt(receipt),
    clearReceipt: (receipt) => createAppUpdateNoticeStore().clearRestartReceipt(receipt),
  });
  messagingRuntime.setAppUpdateControls(controls);
  const unsubscribeRestart = reconcileAppUpdateRestart({
    runtimeId, currentVersion: () => host.application.getVersion(),
    selectDelivery, readMachine,
    isSameConnection: (binding, connectionId) => messagingRuntime.isAppUpdateConnectionCurrent(binding, connectionId),
    onConnection,
  });
  return () => {
    unsubscribe();
    unsubscribeRestart();
    controls.dispose();
    messagingRuntime.setAppUpdateControls(undefined);
  };
}

export async function disposeAppServerOwnerServices(): Promise<void> {
  await closeResearchOwner();
  disposeOwnerRendererEvents();
  setNavigationDetailPendingWakesProjector(undefined);
  setSettledThreadsReleaser(undefined);
  setOperatorRequestScope(undefined);
  unsubscribeSettledPeerCatchUp?.();
  unsubscribeSettledPeerCatchUp = undefined;
  setBundledGitLfsAdvisory(undefined);
  unsubscribeWorkingStateEvents?.();
  unsubscribeWorkingStateEvents = undefined;
  unsubscribeNavigationRemoteEvents?.();
  unsubscribeNavigationRemoteEvents = undefined;
  unsubscribeCodexRestartStatus?.();
  unsubscribeCodexRestartStatus = undefined;
  unsubscribeThreadArchiveSweepStatus?.();
  unsubscribeThreadArchiveSweepStatus = undefined;
  disposeThreadMaintenanceService();
  const registry = getExistingDesktopBackendRegistry();
  registry?.setResearchHandler(undefined);
  registry?.setThreadDependencyToolHandler(undefined);
  registry?.setThreadDependenciesPeerHandler(undefined);
  registry?.setThreadMaintenanceToolHandler(undefined);
  registry?.setTerminalOutputToolHandler?.(undefined);
  registry?.setThreadPullRequestStatusToolHandler(undefined);
  registry?.setThreadPullRequestCanonicalizer(undefined);
  registry?.setReviewPullRequestLookup(undefined);
  registry?.setStackThreadActivityReader(undefined);
  registry?.setPullRequestReferenceResolver(undefined);
  registry?.setThreadPrimaryGitRepositoryReader(undefined);
  registry?.setLocalPullRequestAuthorityResolver(undefined);
  registry?.setThreadPullRequestWatchToolHandler(undefined);
  registry?.setDirectoryGitStatusWriter(undefined);
  registry?.setThreadPrAutoDispatchHandler(undefined);
  setThreadTodoHandsOffRuleWriter(undefined);
  setThreadTodoDependencyMarker(undefined);
  registry?.setThreadPullRequestDetachHandler(undefined);
  registry?.setThreadPrWatchesPeerHandler(undefined);
  registry?.setThreadPullRequestRefreshHandler(undefined);
  setGithubThreadMergeObserver(undefined);
  setGitLabThreadMergeObserver(undefined);
  registry?.setProjectForgeAutomationHandler(undefined);
  try {
    await appServerService?.close();
  } finally {
    resetNavigationIndexReads();
    disposeOperatorRequestService();
  }
}

export function releaseOwnerFederationLeaseSync(): void {
  if (federationLeaseReleasedSync) {
    return;
  }
  federationLeaseReleasedSync = true;
  const runtimeFederationLeaseCoordinator =
    getExistingRuntimeFederationLeaseCoordinator();
  runtimeFederationLeaseCoordinator?.shutdownSync();
}

async function closeOwnerCommandDiscovery(): Promise<void> {
  const outcomes = await Promise.allSettled([closeDesktopSettingsCommandDiscovery(), closeForgeHostDiscovery()]);
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") throw outcome.reason;
  }
}

export function prepareOwnerShutdown(): void {
  ownerShutdownStarted = true;
  appServerService?.preparePrPollingShutdown();
  for (const unsubscribe of ownerSubscriptions) unsubscribe();
  ownerSubscriptions.clear();
  try { getExistingDesktopBackendRegistry()?.checkpointArchiveCleanupsForQuit(); }
  catch (error) { mainLog.error("archive cleanup quit checkpoint failed", { error: error instanceof Error ? error.message : String(error) }); }
  // Announce while the sockets and publishers still exist. No peer acknowledgement wait.
  getExistingDesktopFederationRuntime()?.shutdown.exiting();
  getExistingDesktopFederationRuntime()?.abortRemoteProjectClones();
  getExistingRuntimeMessagingLeaseCoordinator()?.stopRecovery();
  getExistingRuntimeFederationLeaseCoordinator()?.stopRecovery();
  void closeOwnerCommandDiscovery().catch((error: unknown) => {
    // The discovery phase may be skipped if earlier phases use the budget.
    mainLog.warn("owner command discovery cleanup failed", { error: error instanceof Error ? error.message : String(error) });
  });
}

export function disposeOwnerServicesSync(options: { releaseFederationLease?: boolean } = {}): void {
  void closeResearchOwner();
  if (options.releaseFederationLease === false) {
    // Electron's synchronous prelude is followed by the async registry drain.
    prepareDesktopAutomationShutdown();
  } else {
    disposeDesktopAutomationService();
    releaseOwnerFederationLeaseSync();
  }
  // Detached env-action trees (`pnpm dev` and friends) were previously just
  // abandoned here. They keep their stdio pipes, so they *usually* died of
  // SIGPIPE once we went away — but a quiet one could outlive the app and hold
  // its port. The quit dialog promises they get stopped, so stop them.
  const stoppedDetachedCommands = stopAllCodexEnvironmentDetachedCommands();
  if (stoppedDetachedCommands > 0) {
    mainLog.info("stopped detached environment actions on shutdown", {
      count: stoppedDetachedCommands,
    });
  }

  getExistingRuntimeMessagingLeaseCoordinator()?.shutdownSync();
  const manager = getExistingRuntimeLeaseManager();
  if (manager && getOwnerHostServices().runtimePolicy?.exclusiveProfileOwner) {
    manager.release("messaging", "thread_owner");
    if (options.releaseFederationLease !== false) manager.release("federation", "thread_owner");
  }
  if (options.releaseFederationLease !== false) getExistingRuntimeLeaseManager()?.markExited();
}

export async function disposeOwnerServices(source: string, remainingTimeoutMs?: number, disposeUnstartedHost?: () => Promise<void>): Promise<void> {
  ownerShutdownStarted = true;
  mainProcessShutdownPromise ??= (async () => {
    prepareDesktopAutomationShutdown();
    const checkoutShutdown = disposeResourceCheckouts(remainingTimeoutMs === undefined ? undefined : Math.min(2_000, remainingTimeoutMs))
      .catch((error: unknown) => mainLog.warn("checkout shutdown failed", { error: String(error) }));
    try {
      if (shutdownOwner) {
        await shutdownOwner(source, remainingTimeoutMs);
      } else {
        // An interrupted shell boot may have no constructed owner at all.
        // These disposers only release existing instances; they never call getters.
        await disposeUnstartedHost?.();
        await disposeDesktopMessagingRuntime();
        await disposeDesktopFederationRuntime();
        await closeOwnerCommandDiscovery();
      }
    } finally {
      // The registry has published its buffered pricing on the clean path.
      disposeDesktopAutomationService();
    }
    // Keep the scheduler subscribed until registry shutdown drains accepted work.
    disposeScheduledThreadActionService();
    await checkoutShutdown;
    disposeDesktopSettingsService();
    getExistingRuntimeLeaseManager()?.markExited();
    stopProfileRuntimeHeartbeatRefresh();
  })();
  await mainProcessShutdownPromise;
}

/**
 * Tear down the throwaway bootstrap owner and reset process-level owner
 * singletons so the same Electron process can immediately start the graduated
 * active profile without spawning a replacement process.
 */
export async function disposeOwnerServicesForBootstrapGraduation(): Promise<void> {
  prepareOwnerShutdown();
  try {
    await disposeOwnerServices("bootstrap-graduation", 5_000);
  } finally {
    await disposeMcpConnectionGatewayService().catch((error: unknown) => {
      mainLog.warn("bootstrap graduation MCP gateway disposal failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    disposeDesktopAppServerService();
    disposeRuntimeFederationLeaseCoordinator();
    disposeRuntimeMessagingLeaseCoordinator();
    disposeRuntimeLeaseManager();
    disposeThreadTodoService();
    disposeOpenAIDecisionsRuntime();
    disposeProjectForgeAutomationIndex();
    disposeRbacPolicyService();
    resetDesktopNavigationQueryPool();
    resetDesktopNavigationQueryStore();
    await resetSharedCommandDiscovery().catch(() => undefined);
    resetForgeHostDiscovery();
    disposeAppState();
    ownerStartup = undefined;
    mainProcessShutdownPromise = undefined;
    ownerShutdownStarted = false;
    federationLeaseReleasedSync = false;
    shutdownOwner = undefined;
    ownerSubscriptions.clear();
  }
}

function requireFactoryFleet(): FactoryFleetOwner {
  if (!activeFactoryFleet) throw new Error("Shared Factory projects are not ready on this machine.");
  return activeFactoryFleet;
}

function factoryHeldWork(
  service: Pick<ReturnType<typeof getDesktopAppServerService>, "listLocalFactoryProjects">,
  localInstanceId: () => string | undefined,
) {
  return createFactoryHeldWork({
    localInstanceId,
    projectKeys: async (repositoryKeys) => await factoryProjectKeysHere(service, repositoryKeys),
    listIssues: (projectKey) => createFactoryDeliveryLoopStorage().listIssues(projectKey),
    readIssue: (projectKey, issueId) => createFactoryDeliveryLoopStorage().readIssue(projectKey, issueId),
  });
}

/** Owner bindings shared by the composition root and service contract tests. */
export function wireAppServerOwnerServices(boardChecks?: FactoryBoardChecks): void {
  setBundledGitLfsAdvisory((repositoryPath) => {
    appServerService.publishBundledGitLfsAdvisory(repositoryPath);
  });
  unsubscribeWorkingStateEvents?.();
  unsubscribeNavigationRemoteEvents?.();
  const federationRuntime = getDesktopFederationRuntime();
  unsubscribeNavigationRemoteEvents = federationRuntime.onRemoteBackendEvent((event) => {
    invalidateNavigationEvent(event);
    void appServerService.handlePeerEventForDependencies(event);
  });
  unsubscribeWorkingStateEvents = getDesktopBackendRegistry().onEvent((event) => {
    invalidateNavigationEvent(event);
    appServerService.handleAgentEventForWorkingState(event);
    appServerService.handleAgentEventForPrAttachments(event);
    appServerService.handleAgentEventForDependencies(event);
    appServerService.handleAgentEventForPrWatches(event);
  });
  const localForgeRead = (operation: ForgeReadOperation, args: ForgeReadArgs, context: AgentToolCallContext) => appServerService.readForgeForTool(operation, args, context);
  getDesktopBackendRegistry().setForgeReadHandlers(localForgeRead, createOwnerRoutedForgeReadHandler({
    local: localForgeRead,
    runtime: getDesktopFederationRuntime,
    targetStore: getDesktopOverlayStore(),
  }));
  getDesktopBackendRegistry().setForgePrToolHandler(
    async (operation, args, context) => await appServerService.runForgePrToolForAgent(operation, args, context),
    async (operation, args, context) => await appServerService.prepareForgePrToolForAgent(operation, args, context),
    (request, signal) => appServerService.readAttachedReview(request, signal),
  );
  getDesktopBackendRegistry().setForgeToolPolicyResolver(
    () => getDesktopSettingsService().resolveForgeAgentToolPolicy(),
  );
  getDesktopBackendRegistry().setForgeToolRuleWriter(
    async (update) => await getDesktopSettingsService().upsertForgeAgentToolRule(update),
  );
  getDesktopBackendRegistry().setForgeProjectLabelResolver(
    async (repository) => forgeRuleProjectLabel(await readLocalNavigationDirectoryIndex(), repository),
  );
  if (
    typeof federationRuntime.localFederationInstanceId === "function"
    && typeof federationRuntime.ownerTerminalOutputSource === "function"
  ) {
    const terminalOwnerInstanceId = federationRuntime.localFederationInstanceId();
    const terminalOwnerId = () => terminalOwnerInstanceId;
    const localTerminalSource = getOwnerHostServices().localTerminalOutputSource?.(terminalOwnerId);
    getDesktopBackendRegistry().setTerminalOutputToolHandler?.(new TerminalOutputReader(
      combineTerminalOutputSources(terminalOwnerId, [
        ...(localTerminalSource ? [localTerminalSource] : []),
        federationRuntime.ownerTerminalOutputSource(),
      ]),
    ));
  }
  getDesktopBackendRegistry().setThreadPullRequestStatusToolHandler(
    async (args, context) =>
      await appServerService.checkThreadPullRequestStatusForTool(args, context),
  );
  getDesktopBackendRegistry().setThreadPullRequestCanonicalizer(
    async (prs, demand, verifyAttachments) =>
      await appServerService.canonicalizeStoredPullRequests(prs, demand, verifyAttachments),
  );
  getDesktopBackendRegistry().setReviewPullRequestLookup(appServerService.reviewPullRequestLookup);
  getDesktopBackendRegistry().setStackThreadActivityReader((key) => appServerService.stackThreadActivity(key));
  getDesktopBackendRegistry().setPullRequestReferenceResolver(
    async (params) => await appServerService.resolvePullRequestReference(params),
  );
  getDesktopBackendRegistry().setThreadPrimaryGitRepositoryReader((backend, threadId) =>
    appServerService.readPrimaryGitRepository(backend, threadId)
  );
  getDesktopBackendRegistry().setThreadProjectRepositoryResolver(async (backend, threadId) =>
    await appServerService.resolvePrimaryGitRepository(backend, threadId)
  );
  getDesktopBackendRegistry().setLocalPullRequestAuthorityResolver((prKey) =>
    appServerService.isPullRequestLocallyMonitored(prKey)
  );
  getDesktopBackendRegistry().setThreadMaintenanceToolHandler({
    scan: async (request) => await getThreadMaintenanceService().scan(request),
    getScan: (scanId) => getThreadMaintenanceService().getScan(scanId),
    getRun: () => getThreadMaintenanceService().getRun(),
    start: (request) => getThreadMaintenanceService().start(request),
    open: (request) => getOwnerHostServices().threads.openMaintenance(request),
  });
  getDesktopBackendRegistry().setThreadDependencyToolHandler(async (request, provenance, actor) => {
    try {
      const threadDependencies = await appServerService.manageThreadDependencies(request, provenance, actor);
      const projectNotice = appServerService.dependencyProjectNotice(request);
      return { ok: true, data: { threadDependencies, ...(projectNotice ? { projectNotice } : {}) } };
    } catch (error) {
      return { ok: false, error: { code: "invalid_arguments", message: error instanceof Error ? error.message : String(error) } };
    }
  });
  getDesktopBackendRegistry().setThreadDependenciesPeerHandler(async (request, requesterInstanceId, provenance) =>
    await appServerService.manageThreadDependenciesForPeer(request, requesterInstanceId, provenance));
  setNavigationDetailPendingWakesProjector(async (thread, activePrWatches) =>
    await appServerService.listThreadPendingWakes(thread, 0, activePrWatches));
  setOperatorRequestScope(() => appServerService?.operatorRequestScope?.());
  setSettledThreadsReleaser(async (threads) => await appServerService.releaseSettledThreads(threads));
  unsubscribeSettledPeerCatchUp?.();
  unsubscribeSettledPeerCatchUp = federationRuntime.onPeerStatusChanged((instanceId, status) => {
    if (status === "connected") {
      void appServerService.catchUpPeerTurns(instanceId);
      void appServerService.catchUpPeerWaitsOnSettledThreads(instanceId);
      void appServerService.catchUpPeerPrerequisiteNotices(instanceId);
      void appServerService.catchUpPeerOperatorRequests?.(instanceId).catch((error: unknown) => {
        mainLog.warn("Continue After requests not read after peer connected", { error: String(error), instanceId });
      });
      void appServerService.syncRefineryAssignmentsToPeer(instanceId);
      void activeFactoryFleet?.syncPeer(instanceId).catch((error: unknown) => {
        mainLog.warn("Factory project sync failed after peer reconnect", {
          instanceId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      if (typeof appServerService.runFactoryStrandedContinuationSweep === "function") {
        void appServerService.runFactoryStrandedContinuationSweep({ autoDispatch: true }).catch((error: unknown) => {
          mainLog.warn("Factory stranded continuation sweep failed after peer reconnect", {
            instanceId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    } else if (status === "revoked") {
      void appServerService.forgetPeerOperatorRequests?.(instanceId).catch((error: unknown) => {
        mainLog.warn("Continue After requests not cleared after peer was revoked", { error: String(error), instanceId });
      });
    }
  });
  ownerSubscriptions.add(observeFactoryRevisions(
    onFactoryWorkflowRevision,
    listener => getDesktopConfigStore().subscribe(["factory"], listener),
    kind => {
      // Invalidate the old policy's results before publishing the new revision.
      if (kind === "policies") boardChecks?.policyChanged();
      federationRuntime.factoryRevision(kind);
      // Tracking and setup decide whether Auto-fix is held, so open windows re-list it.
      if (kind === "policies") appServerService.refreshPrAutoFixStates();
    },
  ));
  const heldWork = factoryHeldWork(appServerService, () => federationRuntime.knownLocalInstanceId());
  let factoryDispatchHost: ReturnType<typeof createFactoryDispatchHost> | undefined;
  const dispatchHost = () => factoryDispatchHost ??= createFactoryDispatchHost({
    store: createFactoryDispatchReceiptStorage(),
    registry: getDesktopBackendRegistry(),
    overlay: getDesktopOverlayStore(),
    directoryFromKey: projectDirFromKey,
    assertAutomationAllowed: (provider) => assertDesktopProviderAutomationAllowed({ provider, callerOrigin: "factory" }),
    localInstanceId: () => federationRuntime.localFederationInstanceId(),
    isContained: () => federationRuntime.localPlacementHostInfo().isContainedOutpost,
    resolveCheckout: async (repositoryKey) =>
      (await appServerService.resolveFactoryOwnerCheckouts([repositoryKey])).get(repositoryKey)?.key,
    readAssignment: (repositoryKey) => getDesktopConfigStore().read("factory").refineryAssignments?.[repositoryKey],
    evaluateAuthority: async (repositoryKey) => await appServerService.evaluateLocalFactoryRefineryAuthority(repositoryKey),
    readAvailability: () => requireFactoryFleet().localAvailability(),
    admitsCoordinator: (instanceId) => requireFactoryFleet().admitsCoordinator(instanceId),
    ownThread: async (repositoryKey, workItemKey) => await heldWork.ownThread(repositoryKey, workItemKey),
    now: Date.now,
  });
  findHeldFactoryThread = async (repositoryKey, workItemKey) => await dispatchHost().heldThread(repositoryKey, workItemKey);
  ownerSubscriptions.add(() => { findHeldFactoryThread = undefined; });
  federationRuntime.setFactoryPeerHandler({
    syncPeer: async (instanceId) => { await activeFactoryFleet?.syncPeer(instanceId); },
    readPeerStatus: async (request, callerId) => await requireFactoryFleet().status(request, callerId),
    configurePeer: async (request, callerId) => await requireFactoryFleet().configure(request, callerId),
    dispatchPeerThread: async (request, callerId) => await dispatchHost().handle(callerId, request),
    readPeerLocalItems: async (request) => await appServerService.readFactoryPeerLocalItemsForFederation(request),
    readPeerPrStates: async (request) => await appServerService.readFactoryPeerPrStatesForFederation(request),
    advanceLocalStep: async (request) => await appServerService.advanceFactoryLocalStepForOwner(request),
    openLocalPullRequest: async (request) => await appServerService.openFactoryLocalPullRequestForOwner(request),
    controlThreadContinuation: async (request) =>
      await appServerService.controlFactoryThreadContinuationForOwner(request),
    listPeerProjects: async (request) => await appServerService.listFactoryPeerProjectsForFederation(request),
    readPeerPolicies: async (request) => await appServerService.readFactoryPeerPoliciesForFederation(request),
    setPeerAutopilotMode: async (request) => await appServerService.setFactoryPeerAutopilotModeForFederation(request),
    syncRefineryAssignment: async (request) => await appServerService.syncFactoryRefineryAssignmentForFederation(request),
  });
  // Bounded stranded-continuation catchup on owner startup so merges that happened
  // while Factory was closed still surface or dispatch cleanly.
  if (typeof appServerService.runFactoryStrandedContinuationSweep === "function") {
    const strandedSweepTimer = setTimeout(() => {
      void appServerService.runFactoryStrandedContinuationSweep({ autoDispatch: true }).catch((error: unknown) => {
        mainLog.warn("Factory startup stranded continuation sweep failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, 5_000);
    strandedSweepTimer.unref?.();
    ownerSubscriptions.add(() => clearTimeout(strandedSweepTimer));
  }
  getDesktopBackendRegistry().setThreadPrWatchesPeerHandler(async (request) => {
    // Envelope params are the viewer's; only the named fields reach the store.
    const owned = readFederationThreadPrWatchesRequest(request);
    if (!owned) {
      return {
        ok: false,
        error: { code: "invalid_arguments", message: "backend, threadId and the action's argument are required." },
      };
    }
    return await appServerService.manageThreadPrWatches(owned);
  });
  getDesktopBackendRegistry().setThreadPullRequestWatchToolHandler(
    async (args, provenance) => await appServerService.watchThreadPullRequestForTool(args, provenance),
  );
  getDesktopBackendRegistry().setDirectoryGitStatusWriter(
    async (params) => await appServerService.writeDirectoryGitStatusEntry(params),
  );
  getDesktopBackendRegistry().setThreadPullRequestDetachHandler(
    async (request) => await appServerService.detachThreadPullRequest(request),
  );
  getDesktopBackendRegistry().setThreadPullRequestRefreshHandler(
    async (request) =>
      await appServerService.refreshOwnedThreadPullRequests(request),
  );
  setGithubThreadMergeObserver((...args) => appServerService.runObservedThreadPullRequestMerge(...args));
  setGitLabThreadMergeObserver((...args) => appServerService.runObservedThreadPullRequestMerge(...args));
  getDesktopBackendRegistry().setProjectForgeAutomationHandler({
    set: async (request) => await appServerService.setProjectForgeAutomation({
      directoryKey: request.directoryKey,
      automation: request.automation,
    }),
    listHeldWakeups: async (request) => await appServerService.listProjectHeldWakeups({
      directoryKey: request.directoryKey,
    }),
    resolveHeldWakeups: async (request) => await appServerService.resolveProjectHeldWakeups({
      directoryKey: request.directoryKey,
      resolutions: request.resolutions,
    }),
  });
  getDesktopBackendRegistry().setThreadGitWorkingStateRefreshHandler(
    async (request) =>
      await appServerService.refreshThreadGitWorkingState(request),
  );
  setThreadTodoHandsOffRuleWriter(async (request) =>
    await appServerService.addThreadProjectHandsOffRule(request));
  setThreadTodoDependencyMarker(async (request) =>
    await appServerService.markHeldDependencyDone(request));
  getDesktopBackendRegistry().setThreadPrAutoDispatchHandler({
    preferenceChanged: async (request) =>
      await appServerService.handleThreadPrAutoDispatchPreference(request),
    preferencesChanged: async (requests) =>
      await appServerService.handleThreadPrAutoDispatchPreferences(requests),
    cancelPending: async (request) =>
      await appServerService.cancelThreadPrAutoDispatch(request),
    pullRequestChanged: async (request) =>
      await appServerService.setThreadPullRequestAutoFix(request),
    lockChanged: async (request) =>
      await appServerService.handleThreadLockChanged(request),
    sendPendingNow: async (request) =>
      await appServerService.sendThreadPrAutoDispatchNow(request),
    inspect: async (request, context) =>
      await appServerService.getThreadPullRequestAutomationStatus(
        request,
        context,
      ),
  });
  unsubscribeCodexRestartStatus?.();
  unsubscribeCodexRestartStatus =
    getDesktopBackendRegistry().onCodexAppServerRestartStatusChanged((status) => {
      for (const webContents of rendererSubscribers(
        CODEX_RESTART_STATUS_CHANGED_EVENT_CHANNEL,
      )) {
        if (!webContents.isDestroyed()) {
          webContents.send(CODEX_RESTART_STATUS_CHANGED_EVENT_CHANNEL, status);
        }
      }
    });
  unsubscribeThreadArchiveSweepStatus?.();
  unsubscribeThreadArchiveSweepStatus =
    getDesktopBackendRegistry().onThreadArchiveSweepStatusChanged((status) => {
      for (const webContents of rendererSubscribers(
        THREAD_ARCHIVE_SWEEP_STATUS_CHANGED_EVENT_CHANNEL,
      )) {
        if (!webContents.isDestroyed()) {
          webContents.send(THREAD_ARCHIVE_SWEEP_STATUS_CHANGED_EVENT_CHANNEL, status);
        }
      }
    });

}

export function wireOwnerRendererEvents(): void {
  const registry = getDesktopBackendRegistry();
  const host = getOwnerHostServices();
  unsubscribeRegistryEvents?.();
  const federationRuntime = getDesktopFederationRuntime();
  federationRuntime.setAgentEventPublisher((...args) => host.renderer.agentEvent(...args));
  federationRuntime.setEnvironmentSetupProgressPublisher(
    (event) => host.renderer.environmentSetupProgress(event),
  );
  const unsubscribe = subscribeLocalTranscript(registry,
    (event, flushed) => host.renderer.agentEvent(event, flushed), host.renderer.onLocalAgentMembershipChange);
  unsubscribeRegistryEvents = () => {
    // Drain the last renderer batch before detaching the delivery sink.
    try {
      ownerCapabilities(registry).transcripts.stream.flush();
    } finally {
      unsubscribe();
    }
  };
}

export function disposeOwnerRendererEvents(): void {
  unsubscribeRegistryEvents?.();
  unsubscribeRegistryEvents = undefined;
}
