import type { ThreadModelSettings } from "./thread-model-settings";
import type { AcpSessionRuntimeOptions } from "./acp-session-runtime-options";
import type { AcpQuotaHoldStorage } from "../acp/acp-quota-holds";
import type { HeadlessAutomationTurns } from "./headless-automation-turns";
import type { TurnEventObservers } from "./turn-event-observer";
import type { CodexRuntimeSupervisor } from "./codex-runtime-supervisor";
import type { RegistryHandlers } from "./backend-registry-handlers";
import type { RegistryContext } from "./registry-context";
import type { ForgeToolBridge } from "./forge-tool-bridge";
import type { GitHubRepositoryParentLookup } from "../pr-status/github-repository-parent";
import type { ThreadInspectionTools } from "./thread-inspection-tools";
import type { ThreadMcpConnections } from "./thread-mcp-connections";
import type { ManagedReviewService } from "./managed-review-service";
import type { SubAgentMonitorService } from "./subagent-monitor-service";
import type { ThreadUsageLedger } from "./thread-usage-ledger";
import type { ThreadArchiveCoordinator } from "./thread-archive-coordinator";
import type { ThreadWorkspaceService } from "./thread-workspace-service";
import type { ThreadDirectoryService } from "./thread-directory-service";
import type { PlanLimitStore } from "./plan-limit-store";
import type { ThreadOwnerAdmission } from "@pwragent/owner-core/thread-owner-admission";
import type { ClaudeBackend, ClaudeBackendOptions } from "../claude/claude-backend";
import type { DesktopCheckoutHibernationPolicy } from "@pwragent/shared/checkout-hibernation-policy";
import type { DesktopThreadArchivePolicy } from "@pwragent/shared/thread-archive-policy";
import type { ArchiveCleanupCheckpointStorage, TaskMonitorWakeStorage } from "../storage/desktop-runtime-storage";
import type { RestartDispatchPlanOptions } from "./restart-continuation-gate";
import type { CodexModelProviderCatalog } from "./codex-model-provider-catalog";
import type { CodexProviderCatalogRetry, CodexProviderCatalogRetryTimer } from "./codex-provider-catalog-retry";
import type {
  CodexModelProviderSettings,
  OpenCodeVaultProviderEndpoint,
} from "@pwragent/shared/codex-model-providers";
import type { ThreadCorrespondenceStore } from "./thread-correspondence-store";
import type { PendingEnvironmentLaunchStore } from "./pending-environment-launch-store";
import type { RetainedOwnerThreadStorage } from "@pwragent/owner-core/retained-owner-thread-storage";
import type {
  CreateScheduledThreadActionRequest,
  ScheduledThreadActionMutationResponse,
} from "@pwragent/shared/contracts/scheduled-thread-actions";
import type {
  DesktopProviderModelDefaults,
  DesktopProviderThreadModelMigration,
  DesktopSpendAlertPolicy,
  DesktopToolOutputAlertPolicy,
} from "@pwragent/shared/contracts/settings";
import type { LinkedDirectorySummary } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  DesktopHelperModelSettings,
  DesktopTaskMonitorModelChoice,
} from "@pwragent/shared/helper-models";
import type {
  AcpBackendAdapter,
  AcpBackendAdapterOptions,
  AcpClientFactory,
  AcpSessionStoreLike,
  AcpTransportFactory,
  LocalAcpDiscovery,
} from "./acp-backend-adapter";
import type { CodexAppServerRecycleSettings } from "../codex-app-server/app-server-recycle-policy";
import type { ThreadSearchService } from "../thread-search/thread-search-service";
import type { PwrAgentAppManagementHandler } from "../agent-tools/pwragent-app-agent-tools";
import type { PwrAgentStarMapHandler } from "../agent-tools/pwragent-star-map-agent-tools";
import type { McpGatewayToolService } from "../mcp-connections/mcp-gateway-tool-service";
import type { AutomaticCommandTokenMiser } from "../token-miser/automatic-command-reducer";
import type { BoundedCommandCaller } from "../token-miser/bounded-command";
import type { BoundedCommandHelper } from "../token-miser/bounded-command-helper";
import type { TokenMiserHookBridge } from "../token-miser/token-miser-hook-bridge";
import type { TokenMiserDiagnostics } from "../token-miser/token-miser-diagnostics";
import type { TokenMiserService } from "../token-miser/token-miser-service";
import type { TokenMiserStore } from "../token-miser/token-miser-store";
import type { AgentToolMcpServerLike } from "../agent-tools/agent-tool-mcp-server";

import type { CodexProtocolCaptureSession } from "../diagnostics/codex-protocol-capture";
import type { ProtocolCaptureStore } from "../testing/capture-store";
import type { GitDirectoryService } from "./git-directory-service";
import type { GitWorkingStateService } from "./git-working-state-service";
import type { ProviderThreadSnapshotStorage } from "@pwragent/owner-core/provider-thread-snapshot-storage";
import type { AcpAvailableCommandsStorage } from "@pwragent/owner-core/acp-storage";
import type { GitWorkspaceHandoffService } from "./git-workspace-handoff-service";
import type { WorktreeArchiveService } from "./worktree-archive-service";
import type { WorktreeRecoveryService } from "./worktree-recovery-service";
import type { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import type { ProviderId } from "../settings/config-store/config-domains";
import type { ManagedCodexSelectionChange } from "../settings/desktop-settings-service";
import type { BackendModelCatalog } from "./backend-model-catalog";
import type { CodexEnvironmentCommandRunner } from "./codex-environment-runtime";
import type { CodexEnvironmentHydrationStoreLike } from "../storage/codex-environment-hydration-store";
import type { ThreadTurnQueue } from "@pwragent/owner-core/thread-turn-queue";
import type {
  ProviderConcurrencyScheduler,
  ProviderConcurrencyWaitEntry,
} from "@pwragent/owner-core/provider-concurrency-scheduler";
import type { QueuedMessageTitler } from "./queued-message-title";
import type {
  BackendClient,
  BackendRegistryMcpConnectionService,
  BackendRegistryOverlayStoreLike,
  MessagingArchiveCleaner,
  MessagingArchiveCleanupStore,
  ProjectHeldWakeupStoreLike,
  RestartContinuationStoreLike,
  ThreadTitleService,
} from "./backend-registry-types";

export type DesktopBackendRegistryOptions = {
  turnRouting?: import("../turn-routing").TurnRoutingService;
  handlers?: RegistryHandlers;
  ownerAdmission?: ThreadOwnerAdmission;
  getThreadArchivePolicy?: () => DesktopThreadArchivePolicy;
  getCheckoutHibernationPolicy?: () => DesktopCheckoutHibernationPolicy;
  codexClient?: BackendClient;
  overlayStore?: BackendRegistryOverlayStoreLike;
  correspondenceStore?: ThreadCorrespondenceStore;
  pendingEnvironmentLaunchStore?: PendingEnvironmentLaunchStore;
  gitDirectoryService?: GitDirectoryService;
  gitWorkingStateService?: GitWorkingStateService;
  resolveGitHubRepositoryParent?: GitHubRepositoryParentLookup;
  gitWorkspaceHandoffService?: GitWorkspaceHandoffService;
  worktreeArchiveService?: WorktreeArchiveService;
  worktreeRecoveryService?: WorktreeRecoveryService;
  acpAgentStore?: AcpBackendAdapterOptions["acpAgentStore"];
  acpRolloutStore?: AcpBackendAdapterOptions["acpRolloutStore"];
  acpSessionStore?: AcpSessionStoreLike | null;
  acpQuotaHoldStorage?: AcpQuotaHoldStorage;
  acpAvailableCommandsStore?: AcpAvailableCommandsStorage | null;
  providerThreadSnapshotStore?: ProviderThreadSnapshotStorage | null;
  retainedOwnerThreadStorage?: RetainedOwnerThreadStorage | null;
  acpAvailableCommandProbeBudgetMs?: number;
  discoverLocalAcpAgents?: LocalAcpDiscovery;
  /**
   * Opt in to real machine ACP discovery — scanning the operator's machine,
   * and installing/probing a managed Grok build under the PwrAgent root.
   * Only `startOwnerServices()` sets this. Every other construction
   * (all of them in tests) gets `noLocalAcpAgentDiscovery` unless it injects
   * its own `discoverLocalAcpAgents`, so a test cannot reach the machine by
   * forgetting an option.
   */
  useMachineAcpDiscovery?: boolean;
  useMachineClaudeDiscovery?: boolean;
  claudeBackendOptions?: Partial<ClaudeBackendOptions>;
  /** Tests: PwrAgent's worktree roots, which default to ~/.pwragent's. */
  managedWorktreeRoots?: () => Promise<string[]>;
  isAcpAgentEnabled?: (registryId: string) => boolean;
  createAcpClient?: AcpClientFactory;
  /** The transport of an ACP helper's own agent process. */
  createAcpTransport?: AcpTransportFactory;
  /** The cwd of ACP helper sessions; defaults to the profile's helper workspace. */
  resolveAcpHelperWorkspace?: () => Promise<string>;
  agentToolMcpServer?: AgentToolMcpServerLike | null;
  pdfToolMcpServer?: AgentToolMcpServerLike | null;
  mcpConnectionService?: BackendRegistryMcpConnectionService | null;
  messagingStore?: MessagingArchiveCleanupStore | null;
  messagingArchiveCleaner?: MessagingArchiveCleaner | null;
  appManagementHandler?: PwrAgentAppManagementHandler | null;
  starMapHandler?: PwrAgentStarMapHandler | null;
  createScratchProjectDirectory?: () => Promise<string>;
  createScheduledThreadAction?: (
    request: CreateScheduledThreadActionRequest,
    options: { id: string },
  ) => Promise<ScheduledThreadActionMutationResponse>;
  codexEnvironmentCommandRunner?: CodexEnvironmentCommandRunner;
  codexEnvironmentHydrationStore?: CodexEnvironmentHydrationStoreLike;
  threadTitleGenerationService?: ThreadTitleService | null;
  threadSearchService?: ThreadSearchService | null;
  isCodexBootstrapDeferred?: () => boolean;
  isBootstrapMode?: () => boolean;
  resolveCodexDefaultModeRequestUserInput?: () => boolean;
  resolveCodexAgentToolsMcp?: () => boolean;
  codexAgentToolsNativeIpc?: boolean;
  /** Legacy injection accepted for older callers; runMode owns routing. */
  resolveManagedReviewEnabled?: () => boolean;
  resolveDefaultPrAutoDispatchEnabled?: () => boolean;
  resolveProviderModelDefaults?: () => Record<
    string,
    DesktopProviderModelDefaults
  >;
  resolveHelperModelSettings?: () => DesktopHelperModelSettings;
  resolveTaskMonitorModels?: () => Record<string, DesktopTaskMonitorModelChoice>;
  resolvePassSetupVariablesToAgents?: () => boolean;
  resolveUsageAccountGroups?: () => Record<string, string>;
  resolveProviderThreadModelMigrations?: () => Record<
    string,
    DesktopProviderThreadModelMigration
  >;
  resolveCodexFastAllowed?: () => boolean;
  resolveCodexLocalModelIds?: () => string[];
  resolveCodexModelProviders?: () => CodexModelProviderSettings[];
  /** Standalone vault entries OpenCode runs as providers, by classified id. */
  resolveOpenCodeVaultProviders?: () => OpenCodeVaultProviderEndpoint[];
  resolveCodexModelProviderKeys?: () => Promise<Record<string, string>>;
  /** Test seam for provider model discovery; never the network in Vitest. */
  codexModelProviderFetch?: (input: string, init?: RequestInit) => Promise<Response>;
  /** Test seam: the clock that ages provider model reads. */
  codexModelProviderNow?: () => number;
  /** Test seam: the timer of the retry after a failed provider read. */
  codexProviderCatalogRetryTimer?: CodexProviderCatalogRetryTimer;
  resolvePdfAnalysisEnabled?: () => boolean;
  tokenMiserStore?: TokenMiserStore;
  resolveTokenMiserBoundedCommands?: () => boolean;
  resolveTokenMiserEnabled?: () => boolean;
  resolveTokenMiserPollingReviewsEnabled?: () => boolean;
  /** Test seam: how long an ACP session idles before it is closed. */
  acpSessionIdleCloseMs?: number;
  resolveCodexAppServerRecycleSettings?: () => CodexAppServerRecycleSettings;
  /** Test seam: how long a Codex thread idles before it is released. */
  codexThreadIdleUnsubscribeMs?: number;
  configStore?: Pick<DesktopConfigStore, "read" | "subscribe" | "subscribeCodexModelProviders">;
  resolveSpendAlertPolicy?: () => DesktopSpendAlertPolicy;
  resolveToolOutputAlertPolicy?: () => DesktopToolOutputAlertPolicy;
  resolveManagedTokenMiserActivationRequired?: () => boolean;
  resolveCodexDiscoveryPending?: () => boolean;
  markManagedCodexRuntimeSwitchComplete?: () => void;
  /** Overrides the settings service's Codex executable resolution. */
  resolveCodexRuntimeCommand?: () => Promise<{
    command: string;
    version?: string;
  }>;
  watchManagedCodexRuntime?: (
    listener: (
      change: ManagedCodexSelectionChange,
    ) => Promise<unknown> | unknown,
  ) => () => void;
  runtimeInstanceId?: string;
  archiveCleanupCheckpointStore?: ArchiveCleanupCheckpointStorage | null;
  /** `null` keeps held wake-ups in memory only. */
  projectHeldWakeupStore?: ProjectHeldWakeupStoreLike | null;
  taskMonitorWakeStore?: TaskMonitorWakeStorage;
  /** `null` keeps no restart continuations. */
  restartContinuationStore?: RestartContinuationStoreLike | null;
  /** Batch size, delays, and jitter for continuations. Tests only. */
  restartDispatchPlan?: Omit<RestartDispatchPlanOptions, "now">;
  registrySessionId?: string;
  resolveLiveProfileRuntimeInstanceIds?: () => string[];
  runningTurnShutdownStopTimeoutMs?: number;
  /** How long a queued message waits before it is titled. Tests only. */
  queuedMessageTitleSettleMs?: number;
  acpWorktreeRepositoryResolver?: (
    cwd: string,
    options?: { fresh?: boolean },
  ) => Promise<LinkedDirectorySummary | undefined>;
  };

export interface RegistryDependencies {
  routingTools?: import("../agent-tools/pwragent-turn-routing-agent-tools").RoutingTools;
  handlers: RegistryHandlers;
  context: RegistryContext;
  turnEventObservers: TurnEventObservers;
  forgeToolBridge: ForgeToolBridge;
  threadInspectionTools: ThreadInspectionTools;
  threadMcpConnections: ThreadMcpConnections;
  headlessAutomation: HeadlessAutomationTurns;
  acpSessionRuntimeOptions: AcpSessionRuntimeOptions;
  threadModelSettings: ThreadModelSettings;
  managedReviewService: ManagedReviewService;
  subAgentMonitorService: SubAgentMonitorService;
  threadUsageLedger: ThreadUsageLedger;
  threadArchiveCoordinator: ThreadArchiveCoordinator;
  threadWorkspaceService: ThreadWorkspaceService;
  threadDirectoryService: ThreadDirectoryService;
  codexRuntimeSupervisor: CodexRuntimeSupervisor;
  ownerAdmission?: ThreadOwnerAdmission;
  configStore?: DesktopBackendRegistryOptions["configStore"];
  runtimeInstanceId: string;
  projectHeldWakeupStore?: ProjectHeldWakeupStoreLike;
  restartContinuationStore?: RestartContinuationStoreLike;
  restartDispatchPlanOptions: Omit<RestartDispatchPlanOptions, "now">;
  registrySessionId: string;
  runningTurnShutdownStopTimeoutMs: number;
  resolveLiveProfileRuntimeInstanceIdsFn: () => string[];
  mcpConnectionService?: BackendRegistryMcpConnectionService;
  providerThreadSnapshotStore?: ProviderThreadSnapshotStorage;
  retainedOwnerThreadStorage?: RetainedOwnerThreadStorage;
  codexProtocolCaptureSession?: CodexProtocolCaptureSession;
  correspondenceStore: ThreadCorrespondenceStore;
  pendingEnvironmentLaunchStore: PendingEnvironmentLaunchStore;
  resolveCodexDefaultModeRequestUserInputFn: () => boolean;
  resolveCodexAgentToolsMcpFn: () => boolean;
  codexAgentToolsNativeIpc: boolean;
  resolveDefaultPrAutoDispatchEnabledFn: () => boolean;
  resolveProviderModelDefaultsFn: () => Record<
    string,
    DesktopProviderModelDefaults
  >;
  resolveHelperModelSettingsFn: () => DesktopHelperModelSettings;
  resolveTaskMonitorModelsFn: () => Record<string, DesktopTaskMonitorModelChoice>;
  resolvePassSetupVariablesToAgentsFn: () => boolean;
  resolveUsageAccountGroupsFn: () => Record<string, string>;
  resolveProviderThreadModelMigrationsFn: () => Record<
    string,
    DesktopProviderThreadModelMigration
  >;
  resolveCodexLocalModelIdsFn: () => string[];
  resolveCodexModelProvidersFn: () => CodexModelProviderSettings[];
  resolveOpenCodeVaultProvidersFn: () => OpenCodeVaultProviderEndpoint[];
  resolveCodexModelProviderKeysFn: () => Promise<Record<string, string>>;
  resolveCodexFastAllowedFn: () => boolean;
  resolvePdfAnalysisEnabledFn: () => boolean;
  acpSessionIdleCloseMs: number;
  resolveTokenMiserBoundedCommands: () => boolean;
  resolveBoundedCommandHelper: (caller: BoundedCommandCaller) => BoundedCommandHelper | undefined;
  flushBoundedCommandDecisionsUsageFn?: () => Promise<void>;
  closeBoundedCommandDecisionsUsageFn?: () => Promise<void>;
  resolveTokenMiserEnabledFn: () => boolean;
  resolveTokenMiserDefaultEnabledFn: () => boolean;
  resolveTokenMiserPollingReviewsEnabledFn: () => boolean;
  resolveManagedTokenMiserActivationRequiredFn: () => boolean;
  resolveCodexDiscoveryPendingFn: () => boolean;
  resolveToolOutputAlertPolicyFn: () => DesktopToolOutputAlertPolicy;
  resolveSpendAlertPolicyFn: () => DesktopSpendAlertPolicy;
  spendAlertPolicy: DesktopSpendAlertPolicy;
  toolOutputAlertPolicy: DesktopToolOutputAlertPolicy;
  resolveCodexRuntimeCommandFn?: () => Promise<{
    command: string;
    version?: string;
  }>;
  resolveTokenMiserCodexRuntimeFn?: () => Promise<{
    codexCommand: string;
    codexEnv: NodeJS.ProcessEnv;
  }>;
  codexEnvironmentCommandEnv?: NodeJS.ProcessEnv;
  resolveCodexEnvironmentCommandEnv?: () => Promise<NodeJS.ProcessEnv>;
  localFilePrivateStorageRoots: readonly string[];
  codexClient: BackendClient;
  tokenMiserDiagnostics?: TokenMiserDiagnostics;
  tokenMiserStore?: TokenMiserStore;
  tokenMiserService?: TokenMiserService;
  automaticCommandTokenMiser?: AutomaticCommandTokenMiser;
  tokenMiserHookBridge?: TokenMiserHookBridge;
  tokenMiserCodeModeReducerDescriptorPath?: string;
  tokenMiserStateDir?: string;
  acpWorktreeRepositoryResolver: (
    cwd: string,
    options?: { fresh?: boolean },
  ) => Promise<LinkedDirectorySummary | undefined>;
  acpAvailableCommandsStore?: AcpAvailableCommandsStorage;
  acpAvailableCommandProbeBudgetMs: number;
  overlayStore: BackendRegistryOverlayStoreLike;
  mcpGatewayTools?: McpGatewayToolService;
  gitDirectoryService: GitDirectoryService;
  gitWorkingStateService: GitWorkingStateService;
  worktreeArchiveService: WorktreeArchiveService;
  worktreeRecoveryService: WorktreeRecoveryService;
  pdfToolMcpServer?: AgentToolMcpServerLike;
  agentToolMcpServer?: AgentToolMcpServerLike;
  claudeBackend: ClaudeBackend;
  acpBackend: AcpBackendAdapter;
  providerRuntimeFingerprints?: Readonly<Record<ProviderId, string>>;
  messagingStore?: MessagingArchiveCleanupStore | null;
  messagingArchiveCleaner?: MessagingArchiveCleaner | null;
  appManagementHandler?: PwrAgentAppManagementHandler;
  starMapHandler?: PwrAgentStarMapHandler;
  resolveAcpHelperWorkspace: () => Promise<string>;
  createScratchProjectDirectory: () => Promise<string>;
  createScheduledThreadActionFn?: (
    request: CreateScheduledThreadActionRequest,
    options: { id: string },
  ) => Promise<ScheduledThreadActionMutationResponse>;
  threadTitleGenerationService?: ThreadTitleService;
  codexModelProviderCatalog: CodexModelProviderCatalog;
  codexProviderCatalogRetry: CodexProviderCatalogRetry;
  modelCatalog: BackendModelCatalog;
  queuedMessageTitler: QueuedMessageTitler;
  threadTurnQueue: ThreadTurnQueue;
  providerConcurrencyScheduler: ProviderConcurrencyScheduler;
  providerConcurrencyAdmissionListeners: Set<
    (entries: readonly ProviderConcurrencyWaitEntry[]) => void
  >;
  isCodexBootstrapDeferredFn: () => boolean;
  isBootstrapModeFn: () => boolean;
  planLimits: PlanLimitStore;
  captureStores: ProtocolCaptureStore[];
}
