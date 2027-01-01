import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AgentReviewAdmissionStore } from "@pwragent/owner-core/agent-review-admission";
import type { ClaudeBackend } from "../claude/claude-backend";
import type { AcpBackendAdapter } from "./acp-backend-adapter";
import type { BackendClient, BackendRegistryOverlayStoreLike } from "./backend-registry-types";
import type { RegistryTurnState } from "./registry-turn-state";

export type RegistryThreadStore = Pick<BackendRegistryOverlayStoreLike,
  "getThreadOverlayState" | "getThreadOverlayStates" | "getThreadListingOverlayStates"
  | "getThreadMetadata" | "updateThreadMetadata" | "setThreadMcpConnectionIds" | "setThreadModelSettings"
  | "setThreadForkOrigin" | "setThreadHandoffOrigin" | "setThreadScheduledStart"
  | "setTurnFailureCodexInvalidIdRecovery"
> & Partial<Pick<BackendRegistryOverlayStoreLike, "setThreadParent" | "updateSubthreadOrder" | "appendLaunchedThread">>;

// The overlay store requires upsertThreadUsageLine and readThreadPricing, but
// the wiring's getters return undefined for a store without them, and their
// callers test for each before calling it.
export type RegistryUsageStore = Pick<BackendRegistryOverlayStoreLike,
  "upsertThreadUsageLines" | "completeThreadUsageTurn"
  | "completeThreadUsageTurns" | "readThreadUsageActivities" | "readThreadUsageActivityForTurn"
  | "readThreadTurnUsageLines"
  | "readThreadLatestCumulativeUsage"
  | "readPricingHistoryRevision"
  | "readThreadSpendMicros"
  | "listThreadCompactions" | "readLatestThreadCompactionAt" | "readThreadContextWindow" | "recordThreadCompaction" | "readLatestThreadUsageModel"
  | "readThreadTokenMiserGateTotals" | "readThreadUsageSettings" | "readThreadUsageTurnTimeRepairCandidates"
  | "readTokenMiserGatePricingLines" | "repairThreadUsageTurnTimes" | "repairUnfinishedThreadUsageTurns"
> & Partial<Pick<BackendRegistryOverlayStoreLike, "upsertThreadUsageLine" | "readThreadPricing">>;

export type RegistrySubAgentStore = Pick<BackendRegistryOverlayStoreLike,
  "upsertThreadSubAgents" | "reconcileOrphanedThreadSubAgents" | "moveLegacyThreadSubAgents"
  | "getThreadSubAgent" | "getThreadSubAgents" | "listThreadSubAgents"
  | "listThreadSubAgentsByMonitorIdPrefix" | "upsertThreadSubAgent" | "listActiveThreadSubAgents"
  | "listArchiveActiveSubAgentThreadIds"
  | "listEndedThreadTaskMonitors"
>;

export type RegistryWorkspaceStore = Pick<BackendRegistryOverlayStoreLike,
  "readThreadGitWorkingStateCache" | "writeThreadGitWorkingStateCacheEntry"
  | "acknowledgeThreadEnvironmentFailure" | "setThreadCodexEnvironmentRuntime"
  | "listDirectoryLaunchpads"
> & Partial<Pick<BackendRegistryOverlayStoreLike,
  "dropThreadCodexEnvironmentActionLiveOutput" | "flushThreadCodexEnvironmentActionLiveOutputs"
  | "setThreadCodexEnvironmentActionLiveOutput"
>>;

export type RegistryPullRequestStore = Pick<BackendRegistryOverlayStoreLike,
  "addThreadPullRequestReference" | "listActiveThreadPrStatusWatches" | "listAllActivePrStatusWatches"
  | "readPrStatusCache"
>;

export type RegistryReviewStore = Pick<BackendRegistryOverlayStoreLike, "upsertManagedReviewEntry">
  & AgentReviewAdmissionStore;

export type RegistryArchiveStore = Pick<BackendRegistryOverlayStoreLike,
  "setThreadArchiveTombstone" | "setThreadKeepCheckoutAwake" | "upsertWorktreeSnapshot"
  | "upsertWorktreeSnapshots"
  | "forgetThreadArchiveStates" | "getArchiveCleanupOverlayStates" | "listFinishedMonitorWorkerThreadKeys"
  | "listThreadArchiveStates" | "listThreadArchiveStatesFor" | "observeArchivedThreads"
  | "readArchiveCleanupChangeToken"
>;

export type RegistryMessagingStore = Pick<BackendRegistryOverlayStoreLike, "appendMessagingBindingTransition">;

export type RegistryLaunchpadStore = Pick<BackendRegistryOverlayStoreLike,
  "getDirectoryLaunchpad" | "getLaunchpadDefaults" | "mutateDirectoryLaunchpad" | "resetDirectoryLaunchpad"
  | "setLaunchpadDefaults"
> & Partial<Pick<BackendRegistryOverlayStoreLike,
  "adoptLegacyRemoteDirectoryLaunchpad" | "rememberLaunchpadStickyState"
>>;

export type RegistryDirectoryStore = Pick<BackendRegistryOverlayStoreLike,
  "addLinkedDirectory" | "removeLinkedDirectory" | "replaceWorkspaceLinkedDirectory"
> & Partial<Pick<BackendRegistryOverlayStoreLike, "setThreadWorktreeRegistration">>;

export type RegistryToolAccountingStore = Pick<BackendRegistryOverlayStoreLike,
  "readThreadToolAccounting" | "persistThreadToolInvocationBoundary" | "observeToolCompletion" | "finishToolTurn"
  | "readTokenMiserLegacyReplayCounts"
  | "markThreadToolInvocationsNoisy" | "setThreadSpendAlertPending"
  | "claimMonitorJobSuggestion" | "markThreadToolInvocationNoisy"
  | "upsertThreadToolInvocation" | "upsertThreadToolInvocations" | "upsertThreadToolInvocationAlert"
>;

/**
 * A module's view of registry-owned state that it does not own. The
 * composition root passes `() => ports`: the registry's construction ports
 * structurally satisfy each module's host interface, and they are bound only
 * once the registry connects them. Read it at call time, never while
 * constructing.
 */
export type RegistryHost<Host> = () => Host;

/**
 * Domain modules receive these capabilities and import this type, never the
 * registry. Store ports read the overlay store's current method on each call,
 * so read them where they are used: never destructure or keep one, and never
 * read one while constructing. backend-registry-wiring.property.test.ts holds
 * that rule for every module.
 */
export interface RegistryContext {
  readonly turnState: RegistryTurnState;
  readonly stores: {
    readonly threads: RegistryThreadStore;
    readonly usage: RegistryUsageStore;
    readonly subAgents: RegistrySubAgentStore;
    readonly workspaces: RegistryWorkspaceStore;
    readonly toolAccounting: RegistryToolAccountingStore;
    readonly pullRequests: RegistryPullRequestStore;
    readonly reviews: RegistryReviewStore;
    readonly archive: RegistryArchiveStore;
    readonly messaging: RegistryMessagingStore;
    readonly launchpads: RegistryLaunchpadStore;
    readonly directories: RegistryDirectoryStore;
  };
  readonly providers: {
    readonly codex: BackendClient;
    readonly claude: ClaudeBackend;
    readonly acp: AcpBackendAdapter;
  };
  readonly lifecycle: { readonly closed: boolean };
  readonly emit: (event: AgentEvent) => Promise<void>;
}
