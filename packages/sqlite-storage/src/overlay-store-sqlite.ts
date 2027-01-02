import { SetupBootstrapStore } from "./setup-bootstrap-store";
import { threadCyberProgram, type CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import { NAVIGATION_UNREAD_BASELINE_KEY } from "./navigation-unread-schema";
import { FACTORY_WORKTREE_SNAPSHOT_REF_PREFIX } from "@pwragent/shared/factory-delivery-loop";
import type {
  PrAutoDispatchPendingRecord,
  PrAutoDispatchRecoveryResult,
  PrAutoDispatchScheduleResult,
  PrAutoDispatchBudgetReservationResult,
  PrAutoDispatchBudgetCompletionResult,
  PrAutoDispatchRefundResult,
  PrStatusWatchClaim,
  PrStatusWatchThreadRef,
  PrStatusWatchAdvanceResult,
  PrStatusWatchClaimResult,
  PrAutoDispatchStorage,
  PrStatusWatchStorage,
  PrTerminalWatchObservation,
} from "@pwragent/owner-core/pr-status-storage";
export type {
  PrAutoDispatchPendingRecord,
  PrAutoDispatchRecoveryResult,
  PrAutoDispatchScheduleResult,
  PrAutoDispatchBudgetReservationResult,
  PrAutoDispatchBudgetCompletionResult,
  PrStatusWatchClaim,
  PrStatusWatchThreadRef,
  PrStatusWatchAdvanceResult,
  PrStatusWatchClaimResult,
} from "@pwragent/owner-core/pr-status-storage";
import { canonicalizeDetachedPrKeys, normalizeDetachedPrKeys } from "@pwragent/owner-core/detached-pr-keys";
import { patchOwnerThreadMetadata, type OwnerThreadIdentity, type OwnerThreadMetadataPatch, type OwnerThreadRecord, type OwnerThreadRegistry } from "@pwragent/owner-core/thread-storage";
import { claimAgentReviewBudget, rearmAgentReviewBudget, type AgentReviewAdmission, type AgentReviewBudget, type AgentReviewRefusal, type OperatorReviewInput } from "@pwragent/owner-core/agent-review-admission";
import { agentReviewBudgetKey, readAgentReviewBudget, recordSqliteReviewRepair } from "./agent-review-admission-sqlite.js";
import { buildLegacyEncodedThreadIdentityKey, pullRequestAttachmentIntent } from "@pwragent/shared/contracts/navigation";
import { mergeCausalMessagingContext } from "@pwragent/shared/messaging-causal-context";
import { threadContextWindowReading } from "@pwragent/shared/thread-context-window";
import {
  parseUsageLimitObservation,
  validateUsageActivityWindow,
  type ReadUsageActivityRequest,
  type UsageActivityRollup,
  type UsageActivityRow,
  type UsageLimitObservation,
  usageRollupStep,
} from "@pwragent/shared/contracts/usage-activity";
import { createHash, randomUUID } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { READ_NAVIGATION_BACKEND_METADATA } from "./navigation-backend-metadata";
import { prepareSqliteRead } from "./sqlite-prepared-read";
import { sqliteBackendChangeVersion } from "./sqlite-backend-change-version";
import { sqliteChangedThreadKeys, sqliteThreadChangeVersion } from "./sqlite-thread-change-version";
import { DIRECT_REPLACEMENT, DIRECT_SPEND_HISTORY, GAP_CEILING, ROLLED_UP_REPLACEMENT, ROLLED_UP_SPEND_HISTORY } from "./thread-pricing-summary-schema";
import { forgetThreadSpend, projectedThreadSpend, type SpendGateLines } from "./thread-spend-projection";
import { PricingPageCards, PricingPageLiveRows, PricingPagePrices, type PricingPageAccounting, type PricingPageOverlay } from "./pricing-page-overlay";
import type { PricingGateSelection } from "@pwragent/shared/thread-pricing-display";
import { addTokenMiserGateAccountingTotals } from "@pwragent/shared/token-miser-savings-summary";
import { PricingPageMarkers, ThreadPricingPageIndex } from "./thread-pricing-page";
import { watchPricingRows } from "./sqlite-pricing-row-changes";
import { sqliteUsageLedgerVersions, watchPricingPage } from "./sqlite-usage-ledger-change-version";
import {
  PROJECT_CHECKOUT_GROUPS_META_KEY,
  PROJECT_PATH_REDIRECTS_META_KEY,
  sqliteNavigationChangeVersion,
  sqliteOwnerNavigationChangeVersion, sqliteViewerNavigationChangeVersion,
} from "./sqlite-navigation-change-version";
import { buildAppendPinRank, buildPrependPinRank } from "@pwragent/shared/thread-pins";
import {
  applyThreadReactionMutation,
  type ThreadReactionMutation,
} from "@pwragent/shared/thread-reactions";
import { insertSubthreadIdAfter, sortSubthreadSummaries } from "@pwragent/shared/subthreads";
import { navigationLaunchpadProviderKey } from "@pwragent/shared/contracts/navigation";
import {
  isDefaultProjectForgeAutomation,
  resolveProjectForgeAutomation,
  type ProjectForgeAutomation,
} from "@pwragent/shared/project-forge-automation";
import path from "node:path";
import { relativePinRanks } from "./relative-pin-order";
import { managedChildKeyFromParent, ThreadSubAgentTable } from "./thread-sub-agents";
import { managedKeysFromLegacyProjection, prepareScopedManagedMembership } from "./thread-managed-membership";
import { ThreadDependencyStore } from "./thread-dependency-store";
import { ToolTurnEvidence } from "./tool-turn-evidence";
import { readTokenMiserLegacyReplayCounts } from "./token-miser-legacy-replays";
import { prepareSubthreadGroup } from "./subthread-group-sqlite";
import { ThreadUsageActivityTable } from "./thread-usage-activities";
import { INSERT_USAGE_CHECKPOINT_SQL, readUsageCheckpoints } from "./thread-usage-checkpoints";
import { startsUsageCheckpoint, thinUsageCheckpoints } from "@pwragent/shared/usage-timeline";
import { forgetWorkflowForgeBindings } from "./workflow-setup-store";
import { sqliteUsageActivityChangeVersion } from "./sqlite-usage-activity-change-version";
import { CodexEnvironmentLiveOutput } from "./codex-environment-live-output";
import type {
  NavigationLaunchpadAgent,
  ArchiveSubthreadPromotion,
  DirectoryLaunchpadOverlayState,
  DirectoryOverlayState,
  MarkThreadSeenResponse,
  MessagingThreadBindingSummary,
  NavigationBrowseMode,
  NavigationRelativePinMove,
  NavigationRelativeChildMove,
  ThreadQueuedTurnSummary,
  NavigationDirectoryGitStatus,
  NavigationDirectorySummary,
  NavigationLaunchpadDefaults,
  NavigationSnapshot,
  NavigationThreadSummary,
  ProjectCheckoutGroup,
  ProjectPathRedirect,
  SetProjectCheckoutGroupRequest,
  PrSummary,
  ThreadMessagingBindingTransition,
  ThreadLock,
  ThreadOverlayState,
  ThreadPermissionTransition,
  ListPendingThreadSpendAlertsRequest,
  ListPendingThreadSpendAlertsResponse,
  ThreadPrAutoDispatchEventKind,
  ThreadPrAutoDispatchPending,
  RemoteThreadPin,
  ThreadLaunchedThread,
  ThreadQuestionnaireActivity,
  ThreadRewindRecord,
  ThreadSubAgentSummary,
  ThreadTurnFailure,
} from "@pwragent/shared/contracts/navigation";
import type {
  AppServerBackendKind,
  AppServerBackendScope,
  AppServerThreadActivityEntry,
  AppServerThreadMessageOrigin,
  AppServerThreadSummary,
  AppServerThreadTurnMetadata,
  CodexNativeSubAgentSummary,
  LinkedDirectorySummary,
  ThreadExecutionMode,
  ThreadGitWorkingState,
  ThreadToolAccounting,
  ThreadToolAnalysisCoverage,
  ThreadToolInvocationAlert,
  ThreadCompactionRecord,
  ThreadToolInvocationRecord,
  ThreadToolInvocationStatus,
  ThreadToolInvocationSummary,
  WorktreeSnapshotSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { AutomationThreadSummary } from "@pwragent/shared/contracts/automations";
import type {
  DesktopProviderModelDefaults,
  PrAutoDispatchBudgetConfig,
  PrAutoDispatchBudgetStatus,
} from "@pwragent/shared/contracts/settings";
import type { FederatedThreadRef } from "@pwragent/shared/contracts/federation";
import type { NavigationResumeState } from "@pwragent/shared/navigation-resume-state";
import type {
  AcpUsageTurnCompletion,
  ThreadPricingSummary,
  ThreadSpendAlert,
  ThreadUsageLineRecord,
} from "@pwragent/shared/token-usage-pricing";
import type { ThreadPullRequestWatchSummary } from "@pwragent/shared/contracts/thread-tools";
import type { ThreadPrWatchHistoryEntry } from "@pwragent/shared/contracts/thread-pr-watches";
import type { ThreadDependency } from "@pwragent/shared/contracts/thread-dependencies";
import type {
  StarMapArrangementEntry,
  StarMapWorkspaceSnapshot,
  StarMapWorkspaceState,
} from "@pwragent/shared/contracts/star-map";
import {
  ACP_NATIVE_SUBAGENT_MONITOR_ID_PREFIX,
  CLAUDE_NATIVE_SUBAGENT_MONITOR_ID_PREFIX,
  CODEX_NATIVE_SUBAGENT_MONITOR_ID_PREFIX,
  type SubAgentLens,
} from "@pwragent/shared/subagent-kind";
import {
  CODEX_NATIVE_SUBAGENT_NAVIGATION_RETENTION_MS,
  isCodexNativeSubAgentVisibleInNavigation,
} from "@pwragent/shared/subagent-visibility";
import type { FailedSubAgentAttempt } from "@pwragent/shared/contracts/agent";
import type { TokenMiserGateAccountingTotals } from "@pwragent/shared/token-miser-savings-summary";
import {
  isStarMapArrangementEntry,
  isStarMapWorkspaceSnapshot,
  mergeStarMapArrangementEntries,
  parseStarMapWorkspaceSnapshot,
  starMapArrangementEntryKey,
  emptyStarMapWorkspaceState,
  STAR_MAP_WORKSPACE_KEY,
  STAR_MAP_WORKSPACE_VERSION,
} from "@pwragent/shared/contracts/star-map";
import {
  DEFAULT_PULL_REQUEST_PROVIDER,
  AGENT_PERSONA_INSTRUCTIONS_LINE_GUIDANCE,
  MAX_LAUNCHED_THREAD_LOG_ENTRIES,
  MAX_MESSAGING_BINDING_TRANSITION_LOG_ENTRIES,
  MAX_MANAGED_REVIEW_ENTRIES,
  MAX_PERMISSION_TRANSITION_LOG_ENTRIES,
  MAX_QUESTIONNAIRE_ACTIVITY_LOG_ENTRIES,
  MAX_TURN_FAILURE_LOG_ENTRIES,
  NAVIGATION_QUERY_MAX_RESULT_BYTES,
  NAVIGATION_INDEX_MAX_INPUT_BYTES,
  buildPullRequestStatusKey,
  resolvePullRequestIdentity,
  buildThreadIdentityKey,
  encodeLegacyThreadIdentityKey,
  applyNavigationLaunchpadDefaultsPatch,
  applyNavigationLaunchpadProviderSettingsPatch,
  applyNavigationLaunchpadProviderExecutionModeDefaults,
  applyNavigationLaunchpadProviderModelDefaults,
  changedProviderExecutionModeDefaultBackends,
  changedProviderModelDefaultBackends,
  isAcpBackendId,
  isRemoteLaunchpadStorageKey,
  normalizeNavigationBrowseMode,
  normalizeThreadIdentityKey,
  parseThreadIdentityKey,
  projectNavigationLaunchpadProviderSettings,
  resolveDefaultLaunchpadExecutionMode,
} from "@pwragent/shared/contracts/navigation";
import {
  buildFederatedThreadRef,
  federatedThreadIdentityKey,
  isRemoteFederationTarget,
} from "@pwragent/shared/contracts/federation";
import {
  buildNavigationSnapshot,
  materializeNavigationThreads,
  compactNavigationProviderRow,
  serializeNavigationSnapshotForHash,
} from "@pwragent/shared/navigation-state";
import { buildDirectorySummaries, canonicalizeNavigationPath, hasPersistableLaunchpadState, navigationPathIdentity } from "@pwragent/shared/directory-navigation";
import {
  estimateTokenUsageCost,
  listTokenUsagePricingRates,
  resolveTokenUsagePriceUnavailableReason,
} from "@pwragent/shared/token-usage-pricing";
import { OPENROUTER_ASSUMED_PRICING_CATALOG_ID } from "@pwragent/shared/openrouter-assumed-pricing";
import { normalizeNavigationResumeState } from "@pwragent/shared/navigation-resume-state";
import {
  forgetRecentThreadLockNote,
  parseRecentThreadLockNotes,
  rememberRecentThreadLockNote,
} from "@pwragent/shared/thread-lock";
import type BetterSqlite3 from "better-sqlite3";
import type { StateDb } from "./state-db.js";
import type {
  RemoteThreadTarget,
  RemoteThreadTargetStore,
} from "@pwragent/owner-core/remote-thread-target-store";

const THREAD_PRICING_LAZY_REPRICE_BATCH_SIZE = 10;
// The focused thread, its context panel, and a few threads open in other
// windows. A long thread's ledger holds a few MB.
export type { PricingAccountingReader } from "./pricing-page-overlay";

type OpenPricingPage = {
  prices?: PricingPagePrices;
  accounting?: PricingPageAccounting;
  accountingOwner?: object;
  index?: ThreadPricingPageIndex;
  cards: PricingPageCards;
  dirtyCards: Set<string>;
  liveLines: PricingPageLiveRows<ThreadUsageLineRecord>;
  liveCards: PricingPageLiveRows<ThreadSubAgentSummary>;
  localIds: Set<string>;
  decorationKey?: string;
  version: number;
  omittedSubAgentCount?: number;
  markers?: PricingPageMarkers;
  dirtyMarkers: Set<string>;
  dirty: Set<string>;
  stop: () => void;
};

const THREAD_PRICING_CACHE_THREADS = 8;

type ThreadPricingReadParams = {
  backend: ThreadOverlayState["backend"];
  threadId: string;
  /** A publication also delivers older turn prices repaired by its reads. */
  onRepriced?: (line: ThreadUsageLineRecord) => void;
};

// Gaps always use standard reference prices. Compute a bound across dates,
// models and input bands. Each independently rounded nonnegative component
// costs at most twice its unrounded price, even for fractional rates.
const standardRates = listTokenUsagePricingRates().filter(rate => rate.serviceTier === "standard");
const gapMicrosPerComponentToken = 2 * (
  Math.max(...standardRates.map(rate => rate.inputMicrosPerMillion))
  + Math.max(...standardRates.map(rate => rate.cachedInputMicrosPerMillion))
  + 2 * Math.max(...standardRates.map(rate => rate.outputMicrosPerMillion))
) / 1_000_000;

// One maximum per class is an indexed end-of-range lookup. An empty class
// returns NULL. A zero ceiling can still contain a child or negative charge.
function spendCeilingQuery(scope: "direct" | "parent", replacement: 0 | 1): string {
  const lookup = scope === "direct"
    ? "idx_thread_usage_lines_spend_thread WHERE backend = @backend AND thread_id = @threadId AND "
      + DIRECT_SPEND_HISTORY + " AND (" + DIRECT_REPLACEMENT + ")"
    : "idx_thread_usage_lines_spend_parent WHERE backend = @backend AND parent_thread_id = @threadId AND "
      + ROLLED_UP_SPEND_HISTORY + " AND (" + ROLLED_UP_REPLACEMENT + ")";
  return "(SELECT MAX(" + GAP_CEILING + ") FROM thread_usage_lines INDEXED BY " + lookup + " = " + replacement + ")";
}

const THREAD_SPEND_SUMMARY = `
  SELECT SUM(CASE WHEN UPPER(currency) = 'USD' THEN total_cost_micros ELSE 0 END) AS micros,
         SUM(unpriced_usage_line_count) AS unpriced, MIN(ledger_delta_ready) AS ready,
         ` + spendCeilingQuery("direct", 0) + ` AS direct_ceiling,
         ` + spendCeilingQuery("direct", 1) + ` AS direct_replacement,
         ` + spendCeilingQuery("parent", 0) + ` AS parent_ceiling,
         ` + spendCeilingQuery("parent", 1) + ` AS parent_replacement
    FROM thread_pricing_summaries INDEXED BY idx_thread_pricing_summaries_thread
   WHERE backend = @backend AND thread_id = @threadId`;

type ThreadSpendRead = ThreadPricingReadParams & {
  localModelIds: readonly string[];
  liveLines: readonly ThreadUsageLineRecord[];
  liveGates?: SpendGateLines;
};

type ThreadPricingLedgerRead = {
  lines: ThreadUsageLineRecord[];
  omittedSubAgentCount?: number;
  summaries: ThreadPricingSummary[];
};
// A live usage flush stamps one `updated_at` per batch, one line per turn
// running at that moment. On a real 22,000-line profile no flush stamp was
// shared by more than 2 lines; one migration stamp was shared by 7,251.
const THREAD_USAGE_BULK_REWRITE_MIN_LINES = 64;

// PwrAgent recorded no turn usage before 2026.
const EARLIEST_USAGE_TURN_START = Date.UTC(2026, 0, 1);
// Set once the one-time ledger turn time repair has run.
const USAGE_TURN_TIME_REPAIR_META_KEY = "usage_turn_time_repair_v1";

/**
 * A recorded turn start falls between 2026 and the end of next year. A value
 * outside that span is not a clock reading: Claude's UUIDv4 turn ids, read as
 * UUIDv7, stored starts in years such as 2042, 2090, and 6903.
 */
function plausibleUsageTurnStartSpan(now: number): { from: number; before: number } {
  return {
    from: EARLIEST_USAGE_TURN_START,
    before: Date.UTC(new Date(now).getUTCFullYear() + 2, 0, 1),
  };
}

class UnsupportedStarMapWorkspaceVersionError extends Error {}

function assertSupportedStarMapWorkspacePayload(value: unknown): void {
  if (!value || typeof value !== "object") return;
  const version = (value as { version?: unknown }).version;
  if (
    typeof version === "number"
    && version !== STAR_MAP_WORKSPACE_VERSION
  ) {
    throw new UnsupportedStarMapWorkspaceVersionError(
      `Unsupported Star Map workspace version: ${version}`,
    );
  }
}

export type DirectoryGitStatusCacheEntry = {
  directoryKey: string;
  directoryPath?: string;
  directoryUpdatedAt?: number;
  fetchedAt: number;
  gitStatus?: NavigationDirectoryGitStatus;
};

export type WorktreeGitWorkingStateCacheEntry = {
  worktreePath: string;
  fetchedAt: number;
  gitWorkingState?: ThreadGitWorkingState;
};

export type PrStatusCacheEntry = {
  prKey: string;
  provider: string;
  fetchedAt: number;
  pr: PrSummary;
};

/** A viewer's own preferences for one of a peer's directories. */
type RemoteDirectoryOverlayPayload = DirectoryOverlayState & {
  /** When this viewer settled the draft it kept under the owner's bare key. */
  legacyLaunchpadSettledAt?: number;
};

type RemotePinNavigationProjection = {
  rows: NavigationThreadSummary[];
  pins: RemoteThreadPin[];
};

type RemoteThreadPinSnapshotUpdate = {
  ref: FederatedThreadRef;
  summary: NavigationThreadSummary;
  instanceLabel: string;
};

type LocalThreadPrAttachment = {
  backend: AppServerBackendKind;
  threadId: string;
  title?: string;
  snoozedUntil?: number;
  settledAt?: number;
  lockedAt?: number;
  prs: PrSummary[];
};

type RemoteThreadTargetRow = {
  instance_id: string;
  instance_label: string;
  backend: RemoteThreadTarget["backend"];
  thread_id: string;
  first_seen_at: number;
  last_seen_at: number;
};

function remoteThreadTargetFromRow(
  row: RemoteThreadTargetRow,
): RemoteThreadTarget {
  return {
    instanceId: row.instance_id,
    instanceLabel: row.instance_label,
    backend: row.backend,
    threadId: row.thread_id,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  };
}

export type PrAutoDispatchCandidate = {
  backend: ThreadOverlayState["backend"];
  eligibleSince: number;
  prKey: string;
  threadId: string;
};

/**
 * Whether a thread can win the Auto-fix election. A locked thread cannot: the
 * lock hands its PRs to another agent. The candidate rows already leave a
 * locked thread out; this also covers a row written before the lock landed.
 */
function isPrAutoDispatchCandidateEligible(thread: ThreadOverlayState | undefined): boolean {
  return thread?.prAutoDispatchEnabled === true && !thread.lock
    && thread.archiveRetentionStartedAt === undefined && thread.archiveTombstonedAt === undefined;
}

/** A thread's Auto-fix candidacy for one PR that a sync added or removed. */
export type PrAutoDispatchCandidateChange = Omit<PrAutoDispatchCandidate, "eligibleSince">;

export type PrStatusWatchRegistrationResult = {
  status: "watching" | "duplicate";
  /** An active watch already covered this thread, PR and head. */
  existed: boolean;
  watch: ThreadPullRequestWatchSummary;
};

/** Committed retirement changes the registry publishes through the thread-state bus. */
type WriteRemoteThreadPin = {
  ref: FederatedThreadRef;
  summary?: NavigationThreadSummary;
  instanceLabel: string;
  addedAt?: number;
  pinnedVia?: RemoteThreadPin["pinnedVia"];
  /** When supplied, prepend a new or reparented child to its live local parent's order. */
  localInstanceId?: string;
  /** Invoked after commit for each local parent whose `subthreadOrder` changed. */
  onLocalParentSubthreadOrderUpdated?: (parent: {
    backend: ThreadOverlayState["backend"];
    parentThreadId: string;
  }) => void;
};

type RemoteThreadPinRow = {
  instance_id: string;
  backend: FederatedThreadRef["backend"];
  thread_id: string;
  added_at: number;
  payload: string;
  revoked_at: number | null;
  mount_token: string;
};

type RemoteThreadPinPayload = Pick<RemoteThreadPin, "instanceLabel" | "summary" | "pinnedVia" | "localPinnedRank">;

function parseRemoteThreadPinPayload(payload: string): RemoteThreadPinPayload | undefined {
  try {
    return (JSON.parse(payload) as RemoteThreadPinPayload | null) ?? undefined;
  } catch {
    // The row still identifies the mount and can be hydrated by the next read.
    return undefined;
  }
}

function savedRemoteThreadPin(row: RemoteThreadPinRow, includeMountToken = false): RemoteThreadPin {
  const parsed = parseRemoteThreadPinPayload(row.payload);
  return {
    ref: buildFederatedThreadRef({ backend: row.backend, instanceId: row.instance_id, threadId: row.thread_id }),
    addedAt: row.added_at,
    ...(includeMountToken ? { mountToken: row.mount_token } : {}),
    instanceLabel: typeof parsed?.instanceLabel === "string" && parsed.instanceLabel ? parsed.instanceLabel : row.instance_id,
    ...(parsed?.summary && typeof parsed.summary === "object" ? { summary: parsed.summary } : {}),
    ...(parsed?.pinnedVia === "child" || parsed?.pinnedVia === "companion" || parsed?.pinnedVia === "explicit" ? { pinnedVia: parsed.pinnedVia } : {}),
    ...(typeof parsed?.localPinnedRank === "string" && parsed.localPinnedRank ? { localPinnedRank: parsed.localPinnedRank } : {}),
    ...(row.revoked_at !== null ? { revokedAt: row.revoked_at } : {}),
  };
}

type ThreadPlacement = Pick<ThreadOverlayState,
  "pinnedRank" | "settledAt" | "snoozedAt" | "snoozedUntil"
  | "lastSeenAt" | "lastSeenUpdatedAt" | "archiveRestoredAt" | "placementRevision">;

export type ThreadPlacementChange = {
  backend: ThreadOverlayState["backend"];
  threadId: string;
  before: ThreadPlacement;
  after: ThreadPlacement;
};

function threadPlacement(state: ThreadOverlayState): ThreadPlacement {
  const {
    pinnedRank, settledAt, snoozedAt, snoozedUntil, lastSeenAt, lastSeenUpdatedAt,
    archiveRestoredAt, placementRevision,
  } = state;
  return {
    pinnedRank, settledAt, snoozedAt, snoozedUntil, lastSeenAt, lastSeenUpdatedAt,
    archiveRestoredAt, placementRevision,
  };
}

function withPlacementRevision(previous: ThreadOverlayState, next: ThreadOverlayState): ThreadOverlayState {
  if (previous.pinnedRank !== next.pinnedRank || previous.settledAt !== next.settledAt
    || previous.snoozedAt !== next.snoozedAt || previous.snoozedUntil !== next.snoozedUntil) {
    return { ...next, placementRevision: randomUUID() };
  }
  return next;
}

export type ArchivedThreadAutomationRetirement = {
  backend: ThreadOverlayState["backend"];
  threadId: string;
  prWatchesChanged: boolean;
  autoFixChanged: boolean;
  dependencies: Array<Pick<ThreadDependency, "id" | "conditions">>;
};

type ThreadCompactionRow = {
  backend: string;
  cold_cost_micros: number | null;
  cold_uncached_tokens: number | null;
  cold_usage_line_id: string | null;
  compaction_id: string;
  item_id: string | null;
  observed_at: number;
  thread_id: string;
  turn_id: string | null;
  updated_at: number;
};

function readThreadCompactionRow(row: ThreadCompactionRow): ThreadCompactionRecord {
  return {
    backend: row.backend as AppServerBackendKind,
    compactionId: row.compaction_id,
    observedAt: row.observed_at,
    threadId: row.thread_id,
    updatedAt: row.updated_at,
    ...(row.cold_cost_micros !== null ? { coldCostMicros: row.cold_cost_micros } : {}),
    ...(row.cold_uncached_tokens !== null
      ? { coldUncachedTokens: row.cold_uncached_tokens }
      : {}),
    ...(row.cold_usage_line_id !== null
      ? { coldUsageLineId: row.cold_usage_line_id }
      : {}),
    ...(row.item_id !== null ? { itemId: row.item_id } : {}),
    ...(row.turn_id !== null ? { turnId: row.turn_id } : {}),
  };
}

type PrAutoDispatchClaimRow = {
  payload: string;
  pr_key: string;
  status: string;
};

type PrAutoDispatchIncidentRow = {
  active_kinds: string;
  attempt_count: number;
};

type PrAutoDispatchBudgetRow = {
  paused_at: number | null;
  tokens: number;
  updated_at: number;
};

type PrAutoDispatchBudgetReservationRow = {
  reserved_at: number;
};

type PrAutoDispatchBudgetState = {
  pausedAt?: number;
  tokens: number;
};

type PrStatusWatchRow = {
  attempt_count: number;
  payload: string;
};

/** The head_sha column of a terminal watch, which no head binds. */
const TERMINAL_WATCH_HEAD_SHA = "";

function prStatusWatchColumnHeadSha(watch: ThreadPullRequestWatchSummary): string {
  return watch.kind === "terminal" ? TERMINAL_WATCH_HEAD_SHA : watch.headSha;
}

function uniquePrStatusWatchThreads(
  rows: Array<{ backend: string; thread_id: string; pr_key: string }>,
): PrStatusWatchThreadRef[] {
  const threads = new Map<string, PrStatusWatchThreadRef>();
  for (const row of rows) {
    threads.set(JSON.stringify([row.backend, row.thread_id, row.pr_key]), {
      backend: row.backend as ThreadOverlayState["backend"],
      threadId: row.thread_id,
      prKey: row.pr_key,
    });
  }
  return [...threads.values()];
}

/** A watch whose thread's failure something else handles, such as Auto-fix. */
function isCoveredPrStatusWatch(
  row: { backend: string; thread_id: string },
  skipThreadKeys: ReadonlySet<string> | undefined,
): boolean {
  return skipThreadKeys?.has(`${row.backend}:${row.thread_id}`) === true;
}

/** A covered watch that waits on past the failure, for success. */
function isHeldPrStatusWatch(
  row: { backend: string; thread_id: string; notify_on_success: number },
  skipThreadKeys: ReadonlySet<string> | undefined,
): boolean {
  return row.notify_on_success === 1 && isCoveredPrStatusWatch(row, skipThreadKeys);
}

function parsePrStatusWatchSummary(
  payload: string,
): ThreadPullRequestWatchSummary | undefined {
  try {
    const { terminalObservation: _observation, ...parsed } = JSON.parse(payload) as ThreadPullRequestWatchSummary & {
      terminalObservation?: PrTerminalWatchObservation;
    };
    return parsed?.watchId
      && parsed.prKey
      && (parsed.headSha || parsed.kind === "terminal")
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function parsePrAutoDispatchPendingRecord(
  payload: string,
): PrAutoDispatchPendingRecord | undefined {
  try {
    const parsed = JSON.parse(payload) as PrAutoDispatchPendingRecord;
    return parsed?.pending?.fingerprint && typeof parsed.prompt === "string"
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function parsePrAutoDispatchKinds(value: string): ThreadPrAutoDispatchEventKind[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter(
          (kind): kind is ThreadPrAutoDispatchEventKind =>
            kind === "ci-failure" || kind === "merge-conflict",
        )
      : [];
  } catch {
    return [];
  }
}

function clearPrAutoDispatchLease(
  record: PrAutoDispatchPendingRecord,
): PrAutoDispatchPendingRecord {
  const { dispatchLease: _dispatchLease, ...pendingRecord } = record;
  return pendingRecord;
}

export type PrLookupCacheEntry = {
  lookupKey: string;
  provider: string;
  branch: string;
  directoryPaths: string[];
  fetchedAt: number;
  prs: PrSummary[];
};

function normalizePullRequestProvider(provider: string | undefined): string {
  return (provider ?? DEFAULT_PULL_REQUEST_PROVIDER).trim().toLowerCase()
    || DEFAULT_PULL_REQUEST_PROVIDER;
}

function normalizePrSummary(pr: PrSummary): PrSummary {
  const checkState = normalizePrCheckState(pr.checkState ?? pr.state);
  const headSha = normalizeCommitShas(
    pr.headSha ? [pr.headSha] : undefined,
  )?.[0];
  const normalized: PrSummary = {
    ...pr,
    ...resolvePullRequestIdentity(pr),
    state: checkState,
    checkState,
    lifecycleState: pr.lifecycleState ?? legacyPrLifecycleState(pr.state),
    reviewState: pr.reviewState ?? legacyPrReviewState(pr.state),
    mergeState: pr.mergeState ?? "unknown",
    commitShas: normalizeCommitShas(pr.commitShas),
  };
  if (headSha) {
    normalized.headSha = headSha;
  } else {
    delete normalized.headSha;
  }
  const baseRefName = pr.baseRefName?.trim();
  if (baseRefName) {
    normalized.baseRefName = baseRefName;
  } else {
    delete normalized.baseRefName;
  }
  const headRefName = pr.headRefName?.trim();
  if (headRefName) {
    normalized.headRefName = headRefName;
  } else {
    delete normalized.headRefName;
  }
  const linkedDirectoryPaths = [
    ...new Set(
      (pr.linkedDirectoryPaths ?? [])
        .map((directoryPath) => directoryPath.trim())
        .filter(Boolean),
    ),
  ].sort((left, right) => left.localeCompare(right));
  if (linkedDirectoryPaths.length > 0) {
    normalized.linkedDirectoryPaths = linkedDirectoryPaths;
  } else {
    delete normalized.linkedDirectoryPaths;
  }
  return normalized;
}

function mergeLinkedDirectoryPaths(
  left: string[] | undefined,
  right: string[] | undefined,
): string[] | undefined {
  const merged = [
    ...new Set(
      [...(left ?? []), ...(right ?? [])]
        .map((directoryPath) => directoryPath.trim())
        .filter(Boolean),
    ),
  ].sort((leftPath, rightPath) => leftPath.localeCompare(rightPath));
  return merged.length > 0 ? merged : undefined;
}


function filterDetachedPrs(prs: PrSummary[], detachedPrKeys: string[]): PrSummary[] {
  if (detachedPrKeys.length === 0) {
    return prs;
  }
  const detached = new Set(detachedPrKeys);
  return prs.filter((pr) => !detached.has(buildPullRequestStatusKey(pr)));
}

function collectDetachedPrs(
  prs: PrSummary[],
  detachedPrKeys: string[],
): PrSummary[] {
  if (detachedPrKeys.length === 0) {
    return [];
  }
  const detached = new Set(detachedPrKeys);
  return prs.filter((pr) => detached.has(buildPullRequestStatusKey(pr)));
}

function mergePrSummariesByStatusKey(
  existingPrs: PrSummary[] | undefined,
  nextPrs: PrSummary[],
): PrSummary[] | undefined {
  const byKey = new Map<string, PrSummary>();
  for (const pr of existingPrs ?? []) {
    const normalized = normalizePrSummary(pr);
    byKey.set(buildPullRequestStatusKey(normalized), normalized);
  }
  for (const pr of nextPrs) {
    const normalized = normalizePrSummary(pr);
    const key = buildPullRequestStatusKey(normalized);
    const existing = byKey.get(key);
    byKey.set(key, normalizePrSummary({
      ...normalized,
      linkedDirectoryPaths: mergeLinkedDirectoryPaths(
        existing?.linkedDirectoryPaths,
        normalized.linkedDirectoryPaths,
      ),
      ...pullRequestAttachmentIntent(existing, normalized),
    }));
  }
  // Map replacement retains the existing key's position, while a genuinely
  // new attachment is appended. The renderer uses this persisted order for
  // its left-to-right PR chips, so the most recently attached PR stays at the
  // right edge instead of being reordered by its canonical string key.
  const merged = [...byKey.values()];
  return merged.length > 0 ? merged : undefined;
}

function normalizeCommitShas(commitShas: string[] | undefined): string[] | undefined {
  const normalized = [
    ...new Set(
      (commitShas ?? [])
        .map((sha) => sha.trim().toLowerCase())
        .filter((sha) => /^[0-9a-f]{40}$/.test(sha)),
    ),
  ].sort();
  return normalized.length > 0 ? normalized : undefined;
}

function normalizePrCheckState(
  state: string | undefined,
): NonNullable<PrSummary["checkState"]> {
  if (
    state === "passing"
    || state === "failing"
    || state === "pending"
    || state === "unknown"
  ) {
    return state;
  }
  return "unknown";
}

function legacyPrLifecycleState(state: string | undefined): PrSummary["lifecycleState"] {
  if (state === "merged" || state === "closed") {
    return state;
  }
  return "open";
}

function legacyPrReviewState(state: string | undefined): PrSummary["reviewState"] {
  return state === "draft" ? "draft" : "ready_for_review";
}

function getPrLookupCacheKey(entry: {
  provider: string;
  branch: string;
  directoryPaths: string[];
}): string {
  return JSON.stringify({
    lookupVersion: 2,
    provider: normalizePullRequestProvider(entry.provider),
    branch: entry.branch.trim(),
    directoryPaths: [...new Set(entry.directoryPaths.map((path) => path.trim()).filter(Boolean))]
      .sort((left, right) => left.localeCompare(right)),
  });
}

function parseDirectoryGitStatusCachePayload(
  payload: string | null,
): NavigationDirectoryGitStatus | undefined {
  if (!payload) {
    return undefined;
  }

  try {
    return JSON.parse(payload) as NavigationDirectoryGitStatus;
  } catch {
    return undefined;
  }
}

function parseThreadGitWorkingStatePayload(
  payload: string | null,
): ThreadGitWorkingState | undefined {
  if (!payload) {
    return undefined;
  }

  try {
    return JSON.parse(payload) as ThreadGitWorkingState;
  } catch {
    return undefined;
  }
}

function normalizeLaunchpadDefaults(
  defaults: NavigationLaunchpadDefaults,
): NavigationLaunchpadDefaults {
  const next: NavigationLaunchpadDefaults =
    projectNavigationLaunchpadProviderSettings(defaults);
  const providerSettings = next.providerSettings
    ? { ...next.providerSettings }
    : undefined;
  const codexProviderSettings = providerSettings?.codex
    ? { ...providerSettings.codex }
    : undefined;

  if (codexProviderSettings) {
    if (
      codexProviderSettings.serviceTier === "fast" ||
      codexProviderSettings.serviceTier === "priority"
    ) {
      delete codexProviderSettings.serviceTier;
    }
    if (codexProviderSettings.fastMode === false) {
      delete codexProviderSettings.fastMode;
    }
    if (Object.keys(codexProviderSettings).length > 0) {
      providerSettings!.codex = codexProviderSettings;
    } else {
      delete providerSettings!.codex;
    }
  }

  if (providerSettings && Object.keys(providerSettings).length > 0) {
    next.providerSettings = providerSettings;
  } else {
    delete next.providerSettings;
  }

  if (
    next.backend === "codex" &&
    (next.serviceTier === "fast" || next.serviceTier === "priority")
  ) {
    delete next.serviceTier;
  }
  if (next.backend === "codex" && next.fastMode === false) {
    delete next.fastMode;
  }
  return next;
}

const NAVIGATION_BROWSE_MODE_META_KEY = "navigation_browse_mode";
/** Retired: superseded by the Full Access default notice. */
const LAUNCHPAD_AUTO_ACCESS_NOTICE_META_KEY = "launchpad_auto_access_notice";
/** Set once the Full Access default migration check has run for this profile. */
const LAUNCHPAD_FULL_ACCESS_MIGRATION_META_KEY = "launchpad_full_access_migrated";
/**
 * "pending" for existing profiles with saved launchpad state when upgrading to
 * the Full Access default, until the operator acts on or closes the notice;
 * then "dismissed". Absent for fresh profiles.
 */
const LAUNCHPAD_FULL_ACCESS_NOTICE_META_KEY = "launchpad_full_access_notice";
/**
 * Whether the Pinned group, which Updated and Created share, is collapsed.
 * Beside the lens for the same reason: the first paint reads it, and
 * `config.toml` is no home for it because a config write restarts the
 * federation runtime. Written only by a click on the group header, so one
 * commit per toggle.
 */
const NAVIGATION_PINNED_GROUP_COLLAPSED_META_KEY = "navigation_pinned_group_collapsed";
/** The one-time notice that the hourly sweep no longer archives threads. */
const AUTOMATIC_ARCHIVE_RETIRED_NOTICE_META_KEY = "automatic_archive_retired_notice_seen";
/**
 * The operator's recent short lock notes, offered as chips in the lock
 * dialog. Written only when the dialog saves a note or a chip is removed, and
 * not at all when the list would not change.
 */
const THREAD_LOCK_RECENT_NOTES_META_KEY = "thread_lock_recent_notes";
/**
 * Which thread the Star Map manager card reopens. Written once when the
 * manager thread is created (and once more if the operator resets it), so
 * it needs no write budget: this is not a per-turn or per-event write.
 */
const STAR_MAP_MANAGER_THREAD_META_KEY = "star_map_manager_thread";
const VOICE_MANAGER_THREAD_META_KEY = "voice_manager_thread";
const LEGACY_HANDOFF_AGENT_INSTRUCTIONS =
  "Work only on the delegated task from the parent PwrAgent thread. Keep progress and results in this thread.";

/**
 * Re-exported from `@pwragent/shared` so the persisted-lens allowlist has one
 * definition across main, preload, and the renderer. Existing importers keep
 * pointing here.
 */
export { normalizeNavigationBrowseMode };

function shouldApplyAcpExecutionModeSnapshot(
  current: ThreadOverlayState | undefined,
  thread: AppServerThreadSummary,
): boolean {
  return (
    isAcpBackendId(thread.source)
    && thread.executionMode !== undefined
    && (
      current?.executionModeUpdatedAt === undefined
      || (
        thread.updatedAt !== undefined
        && thread.updatedAt > current.executionModeUpdatedAt
      )
    )
  );
}

function remotePinInstanceId(ref: FederatedThreadRef): string {
  if (!isRemoteFederationTarget(ref.target)) {
    throw new Error("Remote thread pins require a remote federation target.");
  }
  return ref.target.instanceId;
}

/**
 * Cached pin summaries persist unstamped: the `federation` stamp (label,
 * peer status, capabilities) is live state re-applied at snapshot-merge
 * time, and persisting a stale copy would let an old peerStatus leak into
 * rendered rows.
 */
function stripFederationStamp(
  summary: NavigationThreadSummary,
): NavigationThreadSummary {
  const { federation: _federation, ...rest } = summary;
  return rest;
}

type NavigationLiveNativeSubAgent = Pick<CodexNativeSubAgentSummary, "threadId" | "threadStatus" | "createdAt" | "updatedAt">;
type NavigationThreadInputs = {
  measureRow?: (key: string, bytes: number) => void;
  measureDirectories?: (bytes: number) => void;
  backend: AppServerBackendScope;
  threads: (AppServerThreadSummary & {
    nativeSubAgentCount?: number;
    liveNativeSubAgents?: readonly NavigationLiveNativeSubAgent[];
  })[];
  workspaceRoots?: string[];
  /** Physical checkout identity to verified primary for separate Git dirs. */
  worktreeRepositoryAliases?: ReadonlyMap<string, { adminPath: string; path: string; label: string }>;
  hasProvider?: (key: string) => boolean;
  handoffDependency?: (child: string, dependency: string) => void;
  managedMembership?: (keys: ReadonlySet<string>) => void;
  inboxClock?: { now: number; observeSnooze(until: number): void };
};

type NavigationUnreadBaseline = { seenUpdatedAt: Record<string, number>; knownThreadKeys: string[] };

export class SqliteOverlayStore implements RemoteThreadTargetStore, OwnerThreadRegistry, PrAutoDispatchStorage, PrStatusWatchStorage {
  private readonly codexEnvironmentLiveOutput = new CodexEnvironmentLiveOutput();
  private managedSubAgentThreadKeysCache?: { generation: number; keys: Set<string> };
  private scopedManagedMembership?: ReturnType<typeof prepareScopedManagedMembership>;
  private subthreadGroup?: ReturnType<typeof prepareSubthreadGroup>;
  private navigationOverlayCache?: {
    dataVersion: number;
    threadChanges: number;
    rows: Map<string, string | null>;
    bytes: number;
  };
  private remotePinNavigationCache?: { version: string; expires: number; projection: RemotePinNavigationProjection };
  private backendReadCache?: {
    scope: string;
    dataVersion: number;
    backendChanges: number;
    state: { knownThreadKeys: string[]; lastSnapshotHash?: string } | undefined;
  };

  // Local repairs can change historical turns outside the current delivery.
  private pricingRepairGeneration = 0;

  readPricingHistoryRevision(): string {
    const dataVersion = this.stateDb.raw.pragma("data_version", { simple: true }) as number;
    return `${dataVersion}:${this.pricingRepairGeneration}`;
  }

  private readonly openPricingPages = new Map<string, OpenPricingPage>();

  /** Recent whole-ledger reads, least recently used first. */
  private readonly threadPricingCache = new Map<string, {
    dataVersion: number;
    ledgerVersion: number;
    subAgentRevision: number;
    basePricing: ThreadPricingLedgerRead;
    pricing: ThreadPricingLedgerRead;
  }>();

  private usageActivityCache?: {
    dataVersion: number;
    activityVersion: number;
    entries: Map<string, { rows: UsageActivityRow[]; truncated: boolean; limitHistory: UsageLimitObservation[] }>;
  };

  /**
   * Per-thread memo for `boundPrecedingThreadUsageSync`: once a Codex turn
   * establishes boundaries for its cumulative baseline, subsequent live
   * observations of the same turn with unchanged baseline cannot discover any
   * new unbounded predecessors while no other thread usage row has changed.
   */
  private readonly codexUsageBoundaryMemo = new Map<string, {
    turnId: string;
    baseline: number;
    cumulativeTotalTokens: number;
    totalTokensPositive: boolean;
    ledgerVersion: number;
    dataVersion: number;
  }>();

  /**
   * Per-thread memo for threads whose unpriced batch made zero pricing
   * progress at a given `(ledgerVersion, dataVersion)`. Avoids repeating
   * `repriceThreadUsageHistory` on every spend/pricing read for permanently
   * unpriceable modeled rows (e.g. local or custom models).
   */
  private readonly unrepriceableThreadLedgerVersions = new Map<string, {
    ledgerVersion: number;
    dataVersion: number;
  }>();

  private readonly knownNavigationKeys = new WeakMap<string[], ReadonlySet<string>>();
  private readonly navigationContextHashes = new Map<AppServerBackendScope, string>();
  private navigationUnreadBaseline?: NavigationUnreadBaseline;
  private readonly directoryLaunchpadListeners = new Set<() => void>();
  private transactionNavigationRead = 0;
  // Compiling this upsert costs about 0.3 ms, because SQLite compiles the
  // triggers on `threads` into it, so every overlay write reuses one copy.
  // The copy is kept with the `prepare` that built it: write metrics wrap
  // `prepare`, and a statement compiled before they attach is never counted.
  private putThreadStatement?: { prepare: unknown; statement: BetterSqlite3.Statement };
  private threadSpendStatement?: { prepare: unknown; statement: BetterSqlite3.Statement };
  private localThreadPrAttachmentsCache?: {
    dataVersion: number;
    threadChanges: number;
    rows: LocalThreadPrAttachment[];
    byPr?: Map<string, LocalThreadPrAttachment[]>;
  };
  private readonly subAgentTable: ThreadSubAgentTable;
  private readonly usageActivityTable: ThreadUsageActivityTable;
  /**
   * The newest PR lookup time per thread key whose unchanged result was not
   * written (see `setThreadPullRequests`). Reads and the stale-observation
   * check treat it as the stored `prsFetchedAt`, as if it had been written.
   */
  private readonly unwrittenPrsFetchedAt = new Map<string, number>();
  readonly setupBootstrap: SetupBootstrapStore;

  constructor(
    private readonly stateDb: StateDb,
    private readonly options: {
      /** Synchronous host ownership probe, rechecked inside the claim transaction. */
      canReclaimPrWatchLease?: (ownerId: string | null, expiresAt: number | null, now: number) => boolean;
    } = {},
  ) {
    const meta = {
      get: (key: string) => stateDb.getMeta(key),
      set: (key: string, value: string) => stateDb.setMeta(key, value),
    };
    this.setupBootstrap = new SetupBootstrapStore(stateDb);
    this.subAgentTable = new ThreadSubAgentTable(stateDb.raw, meta);
    this.usageActivityTable = new ThreadUsageActivityTable(stateDb.raw, meta);
  }

  /** Read-only stamp prevents a post-mutation query joining pre-mutation work. */
  readNavigationSourceVersion(): string {
    const external = this.stateDb.raw.pragma("data_version", { simple: true });
    const local = sqliteNavigationChangeVersion(this.stateDb.raw);
    return `${external}:${local}${this.stateDb.raw.inTransaction ? `:transaction:${++this.transactionNavigationRead}` : ""}`;
  }

  /** Owner-only stamp so viewer pin snapshot writes never invalidate native owner scans. */
  readOwnerNavigationSourceVersion(): string {
    const external = this.stateDb.raw.pragma("data_version", { simple: true });
    const local = sqliteOwnerNavigationChangeVersion(this.stateDb.raw);
    return `${external}:${local}${this.stateDb.raw.inTransaction ? `:transaction:${++this.transactionNavigationRead}` : ""}`;
  }

  /** The cold join proof covers every local and external write, including
   * join dependencies normally refreshed by events such as Auto-fix claims. */
  readNavigationSeedJoinVersion(): string | undefined {
    const db = this.stateDb.raw;
    if (db.inTransaction) return undefined;
    const external = db.pragma("data_version", { simple: true });
    const { changes } = db.prepare("SELECT total_changes() AS changes").get() as { changes: number };
    return `${external}:${changes}`;
  }

  readEnvironmentActionRunsVersion(params: OwnerThreadIdentity): string | undefined {
    if (this.stateDb.raw.inTransaction) return undefined;
    const external = this.stateDb.raw.pragma("data_version", { simple: true });
    const local = sqliteThreadChangeVersion(this.stateDb.raw);
    const live = this.codexEnvironmentLiveOutput.revisionFor(buildThreadIdentityKey(params.backend, params.threadId));
    return `${external}:${local}:${live}`;
  }

  readViewerNavigationSourceVersion(): string {
    const external = this.stateDb.raw.pragma("data_version", { simple: true });
    return `${external}:${sqliteViewerNavigationChangeVersion(this.stateDb.raw)}`;
  }

  readChangedNavigationThreadKeys(before: string, after: string): string[] | undefined {
    const [external, threads, ...rest] = before.split(":");
    const [nextExternal, , ...nextRest] = after.split(":");
    if (external !== nextExternal || rest.length !== 2 || rest.join(":") !== nextRest.join(":")) return undefined;
    return sqliteChangedThreadKeys(this.stateDb.raw, Number(threads))?.map((key) => normalizeThreadIdentityKey(key) ?? key);
  }

  /**
   * Finalize sub-agents whose creating PwrAgent runtime no longer exists.
   *
   * Every repair is committed in one transaction. New summaries identify
   * their owner exactly. Legacy ownerless summaries are repaired only when
   * this is the profile's sole live runtime, so opening a second PwrAgent
   * window can never fail work still owned by the first one.
   */
  async reconcileOrphanedThreadSubAgents(params: {
    currentRuntimeInstanceId: string;
    currentRegistrySessionId: string;
    liveRuntimeInstanceIds: string[];
    sessionStartedAt: number;
  }): Promise<{
    repairedSubAgents: number;
    repairedThreads: number;
    skippedLiveOwners: number;
    skippedOwnerlessWithOtherRuntimes: number;
  }> {
    const liveRuntimeInstanceIds = new Set(params.liveRuntimeInstanceIds);
    liveRuntimeInstanceIds.add(params.currentRuntimeInstanceId);
    const hasOtherLiveRuntime = Array.from(liveRuntimeInstanceIds).some(
      (instanceId) => instanceId !== params.currentRuntimeInstanceId,
    );
    const result = {
      repairedSubAgents: 0,
      repairedThreads: 0,
      skippedLiveOwners: 0,
      skippedOwnerlessWithOtherRuntimes: 0,
    };

    // Cards still inside legacy payloads must be visible to the repair. Once
    // the move is done, stay synchronous like the repair always was: startup
    // begins it during registry construction, before any other write.
    if (!this.subAgentTable.isMoveComplete()) await this.moveLegacyThreadSubAgents();
    const reconcile = this.stateDb.raw.transaction(() => {
      // Only unfinished cards can need repair; finished ones, including every
      // Token Miser gate card, are not in this index.
      const byThread = new Map<string, ThreadSubAgentSummary[]>();
      for (const { storageKey, card } of this.subAgentTable.listIncomplete()) {
        const cards = byThread.get(storageKey);
        if (cards) cards.push(card);
        else byThread.set(storageKey, [card]);
      }

      for (const [storageKey, incomplete] of byThread) {
        let changed = false;
        const subAgents = incomplete.map((subAgent) => {
          if (subAgent.completedAt !== undefined) {
            return subAgent;
          }

          const completedAt = reliableSubAgentCompletionBoundary(subAgent);
          if (subAgentHasTerminalEvidence(subAgent)) {
            changed = true;
            result.repairedSubAgents += 1;
            return {
              ...subAgent,
              completedAt,
              updatedAt: completedAt,
              ...(subAgent.status === "failed"
                ? { status: "failure" as const, outcome: "failure" as const }
                : {}),
            };
          }

          // Codex owns native workers independently of the PwrAgent process
          // that observed them. Reconcile their status through the protocol.
          if (subAgent.backend === "codex" && subAgent.monitorId.startsWith("codex-native:")) {
            return subAgent;
          }

          const ownerRuntimeInstanceId = subAgent.ownerRuntimeInstanceId?.trim();
          const ownerRegistrySessionId = subAgent.ownerRegistrySessionId?.trim();
          const belongsToReplacedCurrentRegistry =
            ownerRuntimeInstanceId === params.currentRuntimeInstanceId
            && Boolean(ownerRegistrySessionId)
            && ownerRegistrySessionId !== params.currentRegistrySessionId;
          if (
            ownerRuntimeInstanceId
            && liveRuntimeInstanceIds.has(ownerRuntimeInstanceId)
            && !belongsToReplacedCurrentRegistry
          ) {
            result.skippedLiveOwners += 1;
            return subAgent;
          }
          if (!ownerRuntimeInstanceId && hasOtherLiveRuntime) {
            result.skippedOwnerlessWithOtherRuntimes += 1;
            return subAgent;
          }
          if (
            !ownerRuntimeInstanceId
            && subAgent.createdAt >= params.sessionStartedAt
          ) {
            return subAgent;
          }

          changed = true;
          result.repairedSubAgents += 1;
          return {
            ...subAgent,
            status: "failure" as const,
            outcome: "failure" as const,
            completedAt,
            updatedAt: completedAt,
            lastMessage: belongsToReplacedCurrentRegistry
              ? "Interrupted when its owning PwrAgent backend registry was replaced before reporting completion."
              : "Interrupted when its owning PwrAgent runtime stopped before reporting completion.",
            completionSource: {
              type: "pwragent_fallback" as const,
              reason: belongsToReplacedCurrentRegistry
                ? "owner_registry_replaced"
                : "owner_runtime_stopped",
              recoveryAttempted: false,
              terminalStatus: "failed" as const,
            },
          };
        });
        if (!changed) {
          continue;
        }

        result.repairedThreads += 1;
        this.subAgentTable.upsert(
          storageKey,
          subAgents.filter((subAgent, index) => subAgent !== incomplete[index]),
        );
      }
    });
    reconcile();
    return result;
  }

  /** Owner worktree maintenance reads PR metadata without selected thread payloads. */
  readDetachedThreadPullRequests(params: { backend: AppServerBackendKind; threadIds: string[] }): Record<string, PrSummary[]> {
    const result: Record<string, PrSummary[]> = {};
    let bytes = 0;
    const keys = params.threadIds.map((id) => buildThreadIdentityKey(params.backend, id));
    for (const row of this.stateDb.raw.prepare(`
      SELECT json_extract(payload, '$.threadId') AS threadId,
        json_extract(payload, '$.detachedPrs') AS prs
      FROM threads WHERE thread_id IN (SELECT value FROM json_each(?))
        AND json_type(payload, '$.detachedPrs') = 'array'
    `).iterate(JSON.stringify(keys)) as Iterable<{ threadId: string; prs: string }>) {
      bytes += Buffer.byteLength(row.prs, "utf8");
      if (bytes > 8 * 1024 * 1024) throw new Error("Detached pull-request metadata exceeds its 8 MiB budget.");
      result[row.threadId] = JSON.parse(row.prs) as PrSummary[];
    }
    return result;
  }

  /** Owner startup initializes this once; ordinary navigation reads never persist a baseline. */
  initializeNavigationUnreadBaseline(threads: readonly NavigationThreadSummary[]): boolean {
    if (this.hasNavigationUnreadBaseline()) return false;
    // Freeze creation exclusions and the provider observations in one
    // transaction so another process sharing the profile cannot split them.
    const baseline = this.stateDb.raw.transaction((): NavigationUnreadBaseline | undefined => {
      if (this.hasNavigationUnreadBaseline()) return undefined;
      const legacy = this.readBackendForProjection("all");
      const rows = this.stateDb.raw.prepare("SELECT thread_key FROM navigation_unread_startup_creations").all() as { thread_key: string }[];
      const created = new Set(rows.map(row => row.thread_key));
      const seenUpdatedAt: Record<string, number> = {};
      if (!legacy?.lastSnapshotHash) {
        for (const thread of threads) {
          const key = buildThreadIdentityKey(thread.source, thread.id);
          if (!created.has(key)) seenUpdatedAt[key] = thread.updatedAt ?? 0;
        }
      }
      const result: NavigationUnreadBaseline = { seenUpdatedAt,
        knownThreadKeys: legacy?.lastSnapshotHash ? legacy.knownThreadKeys : [] };
      const serialized = JSON.stringify(result);
      if (Buffer.byteLength(serialized, "utf8") > 8 * 1024 * 1024) {
        throw new Error("Initial navigation unread baseline exceeds its 8 MiB metadata budget.");
      }
      this.stateDb.raw.prepare("INSERT INTO meta(key, value) VALUES (?, ?)")
        .run(NAVIGATION_UNREAD_BASELINE_KEY, serialized);
      return result;
    }).immediate();
    if (baseline) this.navigationUnreadBaseline = baseline;
    return baseline !== undefined;
  }

  recordNavigationStartupCreation(identity: OwnerThreadIdentity): void {
    if (this.hasNavigationUnreadBaseline()) return;
    // The insert rechecks readiness after acquiring the write lock.
    this.stateDb.raw.prepare(`
      INSERT OR IGNORE INTO navigation_unread_startup_creations (thread_key)
      SELECT ? WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key = ?)
    `).run(buildThreadIdentityKey(identity.backend, identity.threadId), NAVIGATION_UNREAD_BASELINE_KEY);
  }

  private hasNavigationUnreadBaseline(): boolean {
    return this.navigationUnreadBaseline !== undefined || this.stateDb.raw.prepare("SELECT 1 FROM meta WHERE key = ?")
      .get(NAVIGATION_UNREAD_BASELINE_KEY) !== undefined;
  }

  private readNavigationUnreadBaseline(): NavigationUnreadBaseline | undefined {
    if (this.navigationUnreadBaseline) return this.navigationUnreadBaseline;
    const value = this.stateDb.getMeta(NAVIGATION_UNREAD_BASELINE_KEY);
    if (!value) return undefined;
    if (Buffer.byteLength(value, "utf8") > 8 * 1024 * 1024) throw new Error("Navigation unread baseline exceeds its metadata budget.");
    this.navigationUnreadBaseline = JSON.parse(value) as NavigationUnreadBaseline;
    return this.navigationUnreadBaseline;
  }

  private readNavigationUnreadProjection(scope: AppServerBackendScope) {
    const baseline = this.readNavigationUnreadBaseline();
    const backendState = baseline ? undefined : this.readBackendForProjection(scope);
    const known = this.navigationKnownThreadKeys(baseline?.knownThreadKeys ?? backendState?.knownThreadKeys);
    return { baseline, firstSnapshot: !baseline && !backendState?.lastSnapshotHash, previousKnownThreadKeys: known ?? [] };
  }

  private navigationKnownThreadKeys(keys?: string[]): ReadonlySet<string> | undefined {
    if (!keys) return undefined;
    let known = this.knownNavigationKeys.get(keys);
    if (!known) this.knownNavigationKeys.set(keys, known = new Set(keys));
    return known;
  }

  private withNavigationUnreadBaseline(
    thread: AppServerThreadSummary,
    overlay: ThreadOverlayState | undefined,
    seenUpdatedAt: number | undefined,
  ): ThreadOverlayState | undefined {
    if (seenUpdatedAt === undefined || overlay?.lastSeenUpdatedAt !== undefined) return overlay;
    return { backend: thread.source, threadId: thread.id, executionMode: thread.executionMode ?? "default",
      extraLinkedDirectories: [], ...overlay, lastSeenUpdatedAt: seenUpdatedAt };
  }

  /** Seek one observed turn per requested identity. Turns without a fill and
   * pricing updates for older turns cannot displace the last reading. */
  private withNavigationContextWindows(threads: AppServerThreadSummary[], measure?: (row: AppServerThreadSummary, bytes: number) => void): AppServerThreadSummary[] {
    const requested = threads.flatMap((thread, index) =>
      thread.contextWindow ? [] : [[index, thread.source, thread.id]]);
    if (!requested.length) return threads;
    const rows = this.stateDb.raw.prepare(`
      SELECT json_extract(requested.value, '$[0]') AS position,
             turn.final_context_tokens AS totalTokens, turn.model_context_window AS modelContextWindow
      FROM json_each(?) AS requested
      CROSS JOIN thread_usage_turns AS turn ON turn.rowid = (
        SELECT rowid FROM thread_usage_turns
        WHERE backend = json_extract(requested.value, '$[1]') AND thread_id = json_extract(requested.value, '$[2]')
          AND final_context_tokens >= 0 AND model_context_window > 0
        ORDER BY observed_at DESC, rowid DESC LIMIT 1
      )
    `).all(JSON.stringify(requested)) as Array<{ position: number; totalTokens: number; modelContextWindow: number }>;
    if (!rows.length) return threads;
    const projected = threads.slice();
    for (const { position, totalTokens, modelContextWindow } of rows) {
      const contextWindow = { totalTokens, modelContextWindow };
      measure?.(threads[position]!, ',"contextWindow":'.length + JSON.stringify(contextWindow).length);
      projected[position] = { ...threads[position]!, contextWindow };
    }
    return projected;
  }

  /** Complete owner index inputs. Selected configuration and payload collections never enter this read. */
  readNavigationQueryIndex(params: NavigationThreadInputs): { threads: NavigationThreadSummary[]; directories: NavigationDirectorySummary[]; directoryOverlays: Record<string, DirectoryOverlayState> } {
    const { threads, inputBytes } = this.readNavigationQueryThreads(params);
    return { threads, ...this.readNavigationQueryDirectories(threads, params.workspaceRoots, inputBytes, params.measureDirectories) };
  }

  readNavigationQueryThreads(params: NavigationThreadInputs): { threads: NavigationThreadSummary[]; inputBytes: number } {
    const measured = params.measureRow ? new Map<string, number>() : undefined;
    const { baseline, firstSnapshot, previousKnownThreadKeys } = this.readNavigationUnreadProjection(params.backend);
    const managed = this.listManagedSubAgentThreadKeys();
    params.managedMembership?.(managed);
    // Explicit projection before materialization prevents provider additions
    // from silently expanding retained navigation metadata.
    let inputBytes = 0;
    const now = params.inboxClock?.now ?? Date.now();
    const visibleNativeSubAgentSince = now - CODEX_NATIVE_SUBAGENT_NAVIGATION_RETENTION_MS;
    const rawThreadsByKey = new Map<string, AppServerThreadSummary & {
      nativeSubAgentCount?: number;
      liveNativeSubAgents?: readonly NavigationLiveNativeSubAgent[];
    }>();
    const providerRows: AppServerThreadSummary[] = [];
    const keys: string[] = [];
    for (const thread of params.threads) {
      const key = buildThreadIdentityKey(thread.source, thread.id);
      if (managed.has(key)) { measured?.set(key, 0); continue; }
      rawThreadsByKey.set(key, thread);
      const row = compactNavigationProviderRow(thread);
      const bytes = Buffer.byteLength(JSON.stringify(row), "utf8");
      measured?.set(key, bytes);
      inputBytes += bytes;
      if (inputBytes > NAVIGATION_INDEX_MAX_INPUT_BYTES) throw new Error("Owner navigation metadata exceeds its 32 MiB admission budget.");
      providerRows.push(row);
      keys.push(encodeThreadIdentityKeyForStorage(key));
    }
    const persistedNativeSubAgentIds = new Map<string, Set<string>>();
    for (const worker of this.subAgentTable.listVisibleHarnessNavigationWorkers(keys, visibleNativeSubAgentSince)) {
      const key = normalizeThreadIdentityKey(worker.threadId) ?? worker.threadId;
      const source = rawThreadsByKey.get(key)?.source;
      let workerId: string | undefined;
      if (source === "codex" && worker.monitorId.startsWith(CODEX_NATIVE_SUBAGENT_MONITOR_ID_PREFIX) && worker.monitorThreadId) {
        workerId = worker.monitorThreadId;
      } else if (source === "claude" && worker.monitorId.startsWith(CLAUDE_NATIVE_SUBAGENT_MONITOR_ID_PREFIX)) {
        workerId = worker.monitorId;
      } else if (source && isAcpBackendId(source) && worker.monitorId.startsWith(ACP_NATIVE_SUBAGENT_MONITOR_ID_PREFIX)) {
        workerId = worker.monitorId;
      }
      if (!workerId) continue;
      if (worker.terminal && worker.activityAt !== null) {
        params.inboxClock?.observeSnooze(worker.activityAt + CODEX_NATIVE_SUBAGENT_NAVIGATION_RETENTION_MS);
      }
      const existing = persistedNativeSubAgentIds.get(key);
      if (existing) existing.add(workerId);
      else persistedNativeSubAgentIds.set(key, new Set([workerId]));
    }
    const nativeCounts = new Map<string, number>();
    const addVisibleLiveAgents = (
      union: Set<string>,
      agents: readonly NavigationLiveNativeSubAgent[],
    ) => {
      for (const agent of agents) {
        if (!isCodexNativeSubAgentVisibleInNavigation(agent, now)) continue;
        union.add(agent.threadId);
        if (agent.threadStatus !== "active") {
          const activityAt = agent.updatedAt ?? agent.createdAt;
          if (activityAt !== undefined) {
            params.inboxClock?.observeSnooze(activityAt + CODEX_NATIVE_SUBAGENT_NAVIGATION_RETENTION_MS);
          }
        }
      }
    };
    for (const [key, thread] of rawThreadsByKey) {
      const persisted = persistedNativeSubAgentIds.get(key);
      if (thread.codexNativeSubAgents !== undefined) {
        const union = new Set<string>(persisted);
        addVisibleLiveAgents(union, thread.codexNativeSubAgents);
        nativeCounts.set(key, union.size);
      } else if (thread.liveNativeSubAgents !== undefined) {
        const union = new Set<string>(persisted);
        addVisibleLiveAgents(union, thread.liveNativeSubAgents);
        nativeCounts.set(key, union.size);
      } else if (thread.source === "codex" && thread.nativeSubAgentCount !== undefined) {
        nativeCounts.set(key, Math.max(persisted?.size ?? 0, thread.nativeSubAgentCount));
      } else {
        nativeCounts.set(key, persisted?.size ?? 0);
      }
    }
    const overlays: Record<string, ThreadOverlayState | undefined> = {};
    const handoffSources = new Map<string, { sourceBackend: AppServerBackendKind; sourceThreadId: string }>();
    const rows = this.readNavigationOverlayRows(keys, NAVIGATION_INDEX_MAX_INPUT_BYTES - inputBytes);
    for (const row of rows) {
      const bytes = Buffer.byteLength(row.compact, "utf8");
      inputBytes += bytes;
      if (inputBytes > NAVIGATION_INDEX_MAX_INPUT_BYTES) throw new Error("Owner navigation overlay index exceeds its 32 MiB admission budget.");
      const value = JSON.parse(row.compact) as Record<string, unknown>;
      const key = normalizeThreadIdentityKey(row.thread_id) ?? row.thread_id;
      if (measured) measured.set(key, (measured.get(key) ?? 0) + bytes);
      const source = value.handoffGroupSource as { sourceBackend: AppServerBackendKind; sourceThreadId: string } | null;
      if (source?.sourceBackend && source.sourceThreadId) handoffSources.set(key, source);
      delete value.handoffGroupSource;
      const overlay = normalizeThreadOverlayState(
        Object.fromEntries(Object.entries(value).filter(([, field]) => field !== null)) as ThreadOverlayState,
      );
      if (overlay.snoozedUntil) params.inboxClock?.observeSnooze(overlay.snoozedUntil);
      if (params.worktreeRepositoryAliases?.size && overlay.extraLinkedDirectories.length) {
        const identity = (value: string) => navigationPathIdentity(value, process.platform === "win32");
        overlay.extraLinkedDirectories = overlay.extraLinkedDirectories.map((directory) => {
          if (!directory.worktreePath || isHandoffDirectory(directory)) return directory;
          const alias = params.worktreeRepositoryAliases?.get(identity(directory.worktreePath));
          return alias && identity(directory.path) === identity(alias.adminPath)
            ? { ...directory, path: alias.path, label: alias.label } : directory;
        });
      }
      overlays[key] = overlay;
    }
    // Read-only compatibility for handoffs that dropped the remote root owner.
    // Carry only provenance IDs through this bounded index, never the task or
    // workspace payload. Explicit owners and real local parents always win.
    for (const [key, origin] of handoffSources) {
      const child = overlays[key];
      if (!child?.parentThreadId || child.parentThreadInstanceId) continue;
      const parentBackend = child.parentThreadBackend ?? child.backend;
      const parentKey = buildThreadIdentityKey(parentBackend, child.parentThreadId);
      const originKey = buildThreadIdentityKey(origin.sourceBackend, origin.sourceThreadId);
      params.handoffDependency?.(key, parentKey);
      params.handoffDependency?.(key, originKey);
      if (nativeCounts.has(parentKey) || (params.hasProvider?.(parentKey) && !managed.has(parentKey))) continue;
      let source = overlays[originKey];
      if (!source && params.hasProvider?.(originKey) && !managed.has(originKey)) {
        const [stored] = this.readNavigationOverlayRows([encodeThreadIdentityKeyForStorage(originKey)]);
        if (stored) source = JSON.parse(stored.compact) as ThreadOverlayState;
      }
      if (source?.parentThreadInstanceId && source.parentThreadId === child.parentThreadId
        && (source.parentThreadBackend ?? source.backend) === parentBackend) {
        overlays[key] = { ...child, parentThreadInstanceId: source.parentThreadInstanceId };
      }
    }
    const activePrAutoDispatchKeys = this.attachNavigationPrAutoDispatchClaims(overlays);
    for (const thread of baseline ? providerRows : []) {
      const key = buildThreadIdentityKey(thread.source, thread.id);
      const overlay = this.withNavigationUnreadBaseline(thread, overlays[key], baseline?.seenUpdatedAt[key]);
      if (overlay) overlays[key] = overlay;
    }
    const withContext = this.withNavigationContextWindows(providerRows, (thread, bytes) => {
      inputBytes += bytes;
      if (inputBytes > NAVIGATION_INDEX_MAX_INPUT_BYTES) throw new Error("Owner navigation context readings exceed the metadata admission budget.");
      if (measured) {
        const key = buildThreadIdentityKey(thread.source, thread.id);
        measured.set(key, (measured.get(key) ?? 0) + bytes);
      }
    });
    const threads = materializeNavigationThreads({ threads: withContext, overlayByThreadKey: overlays, workspaceRoots: params.workspaceRoots,
      now: params.inboxClock?.now,
      firstSnapshot, previousKnownThreadKeys, parentResolution: "immediate" }).map((thread) => {
        const key = buildThreadIdentityKey(thread.source, thread.id);
        return { ...thread, nativeSubAgentCount: nativeCounts.get(key) ?? 0,
          ...(activePrAutoDispatchKeys.has(key) ? { prAutoDispatchActive: true as const } : {}) };
      });
    if (measured) for (const [key, bytes] of measured) params.measureRow!(key, bytes);
    return { threads, inputBytes };
  }

  readNavigationQueryDirectories(threads: NavigationThreadSummary[], workspaceRoots?: string[], rowBytes = 0, measureDirectories?: (bytes: number) => void) {
    let inputBytes = rowBytes;
    const launchpads: Record<string, DirectoryLaunchpadOverlayState> = {};
    const launchpadPresenceKeys = new Set<string>();
    const drafts = this.stateDb.raw.prepare(`
      SELECT directory_path, json_object(
        'directoryKey', json_extract(payload, '$.directoryKey'),
        'directoryKind', json_extract(payload, '$.directoryKind'),
        'directoryLabel', json_extract(payload, '$.directoryLabel'),
        'directoryPath', json_extract(payload, '$.directoryPath'),
        'backend', json_extract(payload, '$.backend'),
        'executionMode', json_extract(payload, '$.executionMode'),
        'registeredAt', json_extract(payload, '$.registeredAt'),
        'createdAt', json_extract(payload, '$.createdAt'),
        'updatedAt', json_extract(payload, '$.updatedAt'), 'prompt', ''
      ) AS compact FROM directory_launchpads
      WHERE json_extract(payload, '$.registeredAt') IS NOT NULL
        OR (COALESCE(json_extract(payload, '$.hiddenFromDirectoryList'), 0) = 0 AND (
          length(trim(COALESCE(json_extract(payload, '$.prompt'), ''))) > 0
          OR COALESCE(json_array_length(payload, '$.imageAttachments'), 0) > 0
          OR COALESCE(json_array_length(payload, '$.fileAttachments'), 0) > 0
          OR json_extract(payload, '$.settingsTouchedAt') IS NOT NULL
        ))
    `).iterate() as Iterable<{ directory_path: string; compact: string }>;
    for (const row of drafts) {
      inputBytes += Buffer.byteLength(row.compact, "utf8");
      if (inputBytes > NAVIGATION_INDEX_MAX_INPUT_BYTES) throw new Error("Owner navigation overlay index exceeds its 32 MiB admission budget.");
      const value = JSON.parse(row.compact) as Record<string, unknown>;
      launchpads[row.directory_path] = Object.fromEntries(Object.entries(value).filter(([, field]) => field !== null)) as DirectoryLaunchpadOverlayState;
      launchpadPresenceKeys.add(row.directory_path);
    }
    measureDirectories?.(inputBytes - rowBytes);
    const directoryOverlays = this.readAllDirectoryOverlaysSync();
    const directories = buildDirectorySummaries({ threads, launchpadsByKey: launchpads, launchpadPresenceKeys,
      directoryOverlayByKey: directoryOverlays, workspaceRoots,
      checkoutGroups: this.readProjectCheckoutGroups(),
      pathRedirects: this.readProjectPathRedirects() });
    return { directories, directoryOverlays };
  }

  /** Cache only the durable compact projection, never provider rows or mutable
   * materialized navigation objects. External commits and unknown local writes
   * invalidate the generation; putThread invalidates just its own identity.
   * Transactions bypass reuse so rolled-back projections cannot escape.
   */
  private readNavigationOverlayRows(keys: string[], byteBudget = 32 * 1024 * 1024): Array<{ thread_id: string; compact: string }> {
    const generation = {
      dataVersion: this.stateDb.raw.pragma("data_version", { simple: true }) as number,
      threadChanges: sqliteThreadChangeVersion(this.stateDb.raw),
    };
    const inTransaction = this.stateDb.raw.inTransaction;
    if (!inTransaction && (this.navigationOverlayCache?.dataVersion !== generation.dataVersion
      || this.navigationOverlayCache.threadChanges !== generation.threadChanges)) {
      this.navigationOverlayCache = { ...generation, rows: new Map(), bytes: 0 };
    }
    const cache = inTransaction ? undefined : this.navigationOverlayCache;
    const missing: string[] = [];
    const values = new Map<string, string | null>();
    let inputBytes = 0;
    const admit = (key: string, compact: string | null) => {
      inputBytes += Buffer.byteLength(compact ?? "", "utf8");
      if (inputBytes > byteBudget) throw new Error("Owner navigation overlay index exceeds its 32 MiB admission budget.");
      values.set(key, compact);
    };
    for (const key of new Set(keys)) {
      const compact = cache?.rows.get(key);
      if (compact === undefined) missing.push(key);
      else admit(key, compact);
    }
    if (missing.length > 0) {
      for (const key of missing) values.set(key, null);
      const rows = this.stateDb.raw.prepare(`
        WITH projected AS (
          SELECT thread_id, json_extract(payload, '$.cyberAccessProgram') AS program, json_object(
            'backend', json_extract(payload, '$.backend'),
            'threadId', json_extract(payload, '$.threadId'),
            'executionMode', json_extract(payload, '$.executionMode'),
            'executionModeUpdatedAt', json_extract(payload, '$.executionModeUpdatedAt'),
            'model', json_extract(payload, '$.model'),
            'reasoningEffort', json_extract(payload, '$.reasoningEffort'),
            'serviceTier', json_extract(payload, '$.serviceTier'),
            'fastMode', json(CASE json_type(payload, '$.fastMode') WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' END),
            'modelMigrationRevision', json_extract(payload, '$.modelMigrationRevision'),
            'modelSettingsManuallyUpdatedAt', json_extract(payload, '$.modelSettingsManuallyUpdatedAt'),
            'gitBranch', json_extract(payload, '$.gitBranch'),
            'observedGitBranch', json_extract(payload, '$.observedGitBranch'),
            'snoozedUntil', json_extract(payload, '$.snoozedUntil'),
            'snoozedAt', json_extract(payload, '$.snoozedAt'),
            'lastTurnFailedAt', json_extract(payload, '$.turnFailureLog[#-1].occurredAt'),
            'dismissedAt', json_extract(payload, '$.dismissedAt'),
            'lastSeenAt', json_extract(payload, '$.lastSeenAt'),
            'lastSeenUpdatedAt', json_extract(payload, '$.lastSeenUpdatedAt'),
            'extraLinkedDirectories', json_extract(payload, '$.extraLinkedDirectories'),
            'pinnedRank', json_extract(payload, '$.pinnedRank'),
            'settledAt', json_extract(payload, '$.settledAt'),
            'parentThreadId', json_extract(payload, '$.parentThreadId'),
            'parentThreadBackend', json_extract(payload, '$.parentThreadBackend'),
            'parentThreadInstanceId', json_extract(payload, '$.parentThreadInstanceId'),
            'handoffGroupSource', CASE WHEN json_extract(payload, '$.handoffOrigin.groupingMode') = 'subthread' THEN json_object(
              'sourceBackend', json_extract(payload, '$.handoffOrigin.sourceBackend'),
              'sourceThreadId', json_extract(payload, '$.handoffOrigin.sourceThreadId')
            ) END,
            'subthreadOrder', json_extract(payload, '$.subthreadOrder'),
            'subthreadsCollapsed', json(CASE json_type(payload, '$.subthreadsCollapsed') WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' END),
            'prs', json_extract(payload, '$.prs'),
            'reactions', json_extract(payload, '$.reactions'),
            'lock', json_extract(payload, '$.lock'),
            'scheduledStart', json_extract(payload, '$.scheduledStart'),
            'prAutoDispatchEnabled', json(CASE json_type(payload, '$.prAutoDispatchEnabled') WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' END),
            'agent', CASE WHEN json_type(payload, '$.agent') = 'object'
              AND NOT COALESCE(json_extract(payload, '$.agent.instructions') = ?
                AND json_type(payload, '$.handoffOrigin') = 'object'
                AND (json_extract(payload, '$.handoffOrigin.taskTitle') IS NULL
                  OR json_extract(payload, '$.agent.name') = json_extract(payload, '$.handoffOrigin.taskTitle')), 0) THEN json_object(
              'name', json_extract(payload, '$.agent.name'),
              'instructions', '',
              'instructionLineCount', json_extract(payload, '$.agent.instructionLineCount'),
              'instructionsTooLong', json(CASE json_type(payload, '$.agent.instructionsTooLong') WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' END),
              'createdAt', json_extract(payload, '$.agent.createdAt'),
              'updatedAt', json_extract(payload, '$.agent.updatedAt')
            ) END
          ) AS compact FROM threads WHERE thread_id IN (SELECT value FROM json_each(?))
        )
        -- Keep the common case free of both a null field and a second JSON pass.
        SELECT thread_id, CASE WHEN program IS NULL THEN compact
          ELSE json_set(compact, '$.cyberAccessProgram', program)
        END AS compact FROM projected
      `).iterate(LEGACY_HANDOFF_AGENT_INSTRUCTIONS, JSON.stringify(missing)) as Iterable<{ thread_id: string; compact: string }>;
      for (const row of rows) admit(row.thread_id, row.compact);
      if (cache) {
        for (const key of missing) {
          const compact = values.get(key)!;
          const bytes = Buffer.byteLength(key, "utf8") + Buffer.byteLength(compact ?? "", "utf8");
          // Bound retained serialized metadata and missing identities alike.
          if (bytes > 8 * 1024 * 1024) continue;
          if (cache.bytes + bytes > 8 * 1024 * 1024 || cache.rows.size >= 10_000) {
            cache.rows.clear(); cache.bytes = 0;
          }
          cache.rows.set(key, compact); cache.bytes += bytes;
        }
      }
    }
    return [...values].flatMap(([thread_id, compact]) => compact === null ? [] : [{ thread_id, compact }]);
  }

  async reconcileNavigationSnapshot(params: {
    backend: AppServerBackendScope;
    fetchedAt: number;
    gitStatusByDirectoryKey?: Record<string, NavigationDirectoryGitStatus | undefined>;
    /**
     * Active messaging bindings per thread, keyed by thread identity key.
     * Sourced from the desktop messaging sqlite store. Optional so tests
     * (and any future callers without messaging) can keep working.
     */
    messagingBindingsByThreadKey?: Record<
      string,
      MessagingThreadBindingSummary[] | undefined
    >;
    automationsByThreadKey?: Record<string, AutomationThreadSummary | undefined>;
    /**
     * In-memory permission-mode queue map keyed by thread identity. The queue
     * lives on the registry (not in sqlite) but must be merged onto the
     * snapshot so renderers connecting after the queued bus event still
     * see the queued state. Also feeds the snapshot hash so changes
     * invalidate the cache.
     */
    queuedExecutionModesByThreadKey?: Record<
      string,
      { mode: ThreadExecutionMode; queuedAt: number; nativeMode?: string } | undefined
    >;
    /**
     * Read projection of the registry's in-memory turn FIFO. Attached to
     * outgoing thread summaries (and hashed) so every window and viewer
     * sees queued messages, mirroring queuedExecutionModesByThreadKey.
     */
    queuedTurnsByThreadKey?: Record<string, ThreadQueuedTurnSummary[]>;
    /**
     * A bounded provider page that is useful for early rendering but does not
     * represent the complete backend. Partial snapshots must not replace the
     * durable completeness baseline or initialize per-thread seen metadata.
     */
    partial?: boolean;
    threads: AppServerThreadSummary[];
    workspaceRoots?: string[];
  }): Promise<NavigationSnapshot> {
    const backendState = this.getBackend(params.backend);
    const firstSnapshot = !backendState?.lastSnapshotHash;
    const persistReconciliation = params.partial !== true;
    const managedSubAgentThreadKeys = this.listManagedSubAgentThreadKeys();
    // Parent overlays are the durable source of truth for PwrAgent-managed
    // workers. Filter by that relationship as well as provider metadata so
    // children created by older builds cannot leak into local or federated
    // navigation after managed transcripts became durable.
    const threads = params.threads.filter(
      (thread) => !managedSubAgentThreadKeys.has(
        buildThreadIdentityKey(thread.source, thread.id),
      ),
    );

    if (persistReconciliation && firstSnapshot) {
      for (const thread of threads) {
        const threadKey = buildThreadIdentityKey(thread.source, thread.id);
        const current = this.getThread(threadKey);
        const applyAcpExecutionModeSnapshot =
          shouldApplyAcpExecutionModeSnapshot(current, thread);
        this.putThread(threadKey, {
          ...(current ?? {}),
          backend: thread.source,
          threadId: thread.id,
          executionMode: isAcpBackendId(thread.source)
            ? applyAcpExecutionModeSnapshot
              ? thread.executionMode ?? current?.executionMode ?? "default"
              : current?.executionMode ?? thread.executionMode ?? "default"
            : current?.executionMode ?? thread.executionMode ?? "default",
          executionModeUpdatedAt: isAcpBackendId(thread.source)
            ? applyAcpExecutionModeSnapshot && thread.executionMode
              ? thread.updatedAt
              : current?.executionModeUpdatedAt
            : current?.executionModeUpdatedAt,
          model: current?.model ?? thread.model,
          reasoningEffort: current?.reasoningEffort ?? thread.reasoningEffort,
          serviceTier: current?.serviceTier ?? thread.serviceTier,
          fastMode: current?.fastMode ?? thread.fastMode,
          cyberAccessProgram: threadCyberProgram(current, thread),
          agent: current?.agent,
          gitBranch: current?.gitBranch,
          observedGitBranch: current?.observedGitBranch,
          codexEnvironmentRuntime:
            current?.codexEnvironmentRuntime ?? thread.codexEnvironmentRuntime,
          retainedBranchDriftPairs: current?.retainedBranchDriftPairs,
          managedReviewEntries: current?.managedReviewEntries,
          pendingManagedReviewContextEntryIds:
            current?.pendingManagedReviewContextEntryIds,
          handoffOrigin: current?.handoffOrigin,
          lastSeenAt: params.fetchedAt,
          lastSeenUpdatedAt: thread.updatedAt,
          extraLinkedDirectories: current?.extraLinkedDirectories ?? [],
          worktreeSnapshots: current?.worktreeSnapshots ?? [],
          pinnedRank: current?.pinnedRank,
          parentThreadId: current?.parentThreadId,
          parentThreadBackend: current?.parentThreadBackend,
          subthreadOrder: current?.subthreadOrder,
          subthreadsCollapsed: current?.subthreadsCollapsed,
          permissionTransitionLog: current?.permissionTransitionLog,
          messagingBindingTransitionLog:
            current?.messagingBindingTransitionLog,
          turnFailureLog: current?.turnFailureLog,
          questionnaireActivityLog: current?.questionnaireActivityLog,
          rewindLog: current?.rewindLog,
          launchedThreadLog: current?.launchedThreadLog,
        });
      }
    }

    // One narrowed read for every check and summary below. A write re-reads
    // the full row, and then its own summary overlay.
    const summaryOverlays = this.readNavigationSummaryOverlays(
      threads.map((thread) => buildThreadIdentityKey(thread.source, thread.id)),
    );
    const rewrite = (threadKey: string, change: (current: ThreadOverlayState) => ThreadOverlayState) => {
      const current = this.getThread(threadKey);
      if (!current) return;
      this.putThread(threadKey, change(current));
      summaryOverlays.set(threadKey, this.readNavigationSummaryOverlays([threadKey]).get(threadKey));
    };

    for (const thread of persistReconciliation ? threads : []) {
      if (!isAcpBackendId(thread.source) || !thread.executionMode) {
        continue;
      }
      const threadKey = buildThreadIdentityKey(thread.source, thread.id);
      const current = summaryOverlays.get(threadKey);
      if (
        current
        && shouldApplyAcpExecutionModeSnapshot(current, thread)
        && (
          current.executionMode !== thread.executionMode
          || current.executionModeUpdatedAt !== thread.updatedAt
        )
      ) {
        rewrite(threadKey, (stored) => ({
          ...stored,
          executionMode: thread.executionMode,
          executionModeUpdatedAt: thread.updatedAt,
        }));
      }
    }

    // Agent names originate from the thread title when a thread is promoted
    // or created as an Agent. Keep that invariant across older builds that
    // renamed only the provider thread and left the overlay name stale.
    for (const thread of persistReconciliation ? threads : []) {
      const threadTitle = thread.title.trim();
      if (!threadTitle) {
        continue;
      }
      const threadKey = buildThreadIdentityKey(thread.source, thread.id);
      const current = summaryOverlays.get(threadKey);
      if (current?.agent && current.agent.name !== threadTitle) {
        rewrite(threadKey, (stored) => stored.agent ? {
          ...stored,
          agent: {
            ...stored.agent,
            name: threadTitle,
            updatedAt: params.fetchedAt,
          },
        } : stored);
      }
    }

    const overlayByThreadKey = Object.fromEntries(
      threads.map((thread) => {
        const threadKey = buildThreadIdentityKey(thread.source, thread.id);
        const overlay = summaryOverlays.get(threadKey);
        const queue = params.queuedExecutionModesByThreadKey?.[threadKey];
        if (queue) {
          // Merge the in-memory queue onto the persisted overlay so
          // mid-restart / mid-connect renderers see the queued state
          // without needing a follow-up bus event.
          const merged: ThreadOverlayState = overlay
            ? {
                ...overlay,
                queuedExecutionMode: queue.mode,
                queuedNativeMode: queue.nativeMode,
                queuedExecutionModeAt: queue.queuedAt,
              }
            : {
                backend: thread.source,
                threadId: thread.id,
                executionMode: thread.executionMode ?? "default",
                extraLinkedDirectories: [],
                queuedExecutionMode: queue.mode,
                queuedNativeMode: queue.nativeMode,
                queuedExecutionModeAt: queue.queuedAt,
              };
          return [threadKey, merged];
        }
        return [threadKey, overlay];
      }),
    );

    const launchpadDefaults = this.readLaunchpadDefaults();
    const launchpadsByKey = this.readAllDirectoryLaunchpads();
    // Unit D (plan 2026-05-09-002): pull the directory pin overlay
    // map and pass it through so `buildDirectorySummaries` attaches
    // `pinnedRank` to each summary. Mirrors how `launchpadsByKey`
    // is loaded.
    const directoryOverlayByKey = this.readAllDirectoryOverlaysSync();

    const snapshot = buildNavigationSnapshot({
      backend: params.backend,
      fetchedAt: params.fetchedAt,
      firstSnapshot,
      gitStatusByDirectoryKey: params.gitStatusByDirectoryKey,
      launchpadDefaults,
      launchpadsByKey,
      directoryOverlayByKey,
      checkoutGroups: this.readProjectCheckoutGroups(),
      pathRedirects: this.readProjectPathRedirects(),
      automationsByThreadKey: params.automationsByThreadKey,
      messagingBindingsByThreadKey: params.messagingBindingsByThreadKey,
      overlayByThreadKey,
      previousKnownThreadKeys: backendState?.knownThreadKeys ?? [],
      threads: this.withNavigationContextWindows(threads),
      unchanged: false,
      workspaceRoots: params.workspaceRoots,
    });

    if (params.queuedTurnsByThreadKey) {
      // Attach BEFORE hashing so queue changes invalidate the
      // unchanged-snapshot cache like any other thread-state change.
      snapshot.threads = snapshot.threads.map((thread) => {
        const queuedTurns = params.queuedTurnsByThreadKey?.[
          buildThreadIdentityKey(thread.source, thread.id)
        ];
        return queuedTurns?.length ? { ...thread, queuedTurns } : thread;
      });
    }

    const nextHash = persistReconciliation
      ? "sha256:" + createHash("sha256").update(serializeNavigationSnapshotForHash({
          backend: params.backend,
          directories: snapshot.directories,
          launchpadDefaults: snapshot.launchpadDefaults,
          threads: snapshot.threads,
        })).digest("hex")
      : undefined;
    const durableStateUnchanged =
      persistReconciliation
      && backendState?.lastSnapshotHash === nextHash;

    if (persistReconciliation && !durableStateUnchanged) {
      this.putBackend(params.backend, {
        knownThreadKeys: threads.map((thread) =>
          buildThreadIdentityKey(thread.source, thread.id),
        ),
        lastSnapshotHash: nextHash,
      });
    }

    // Legacy snapshots keep a durable membership baseline. Context-only
    // changes must reach those clients without writing the baseline again.
    let unchanged = durableStateUnchanged;
    if (persistReconciliation) {
      const readings = snapshot.threads.flatMap((thread) => thread.contextWindow
        ? [[thread.source, thread.id, thread.contextWindow.totalTokens, thread.contextWindow.modelContextWindow]] : []);
      const contextHash = readings.length ? createHash("sha256").update(JSON.stringify(readings)).digest("hex") : undefined;
      unchanged &&= this.navigationContextHashes.get(params.backend) === contextHash;
      if (contextHash) this.navigationContextHashes.set(params.backend, contextHash);
      else this.navigationContextHashes.delete(params.backend);
    }
    return { ...snapshot, unchanged };
  }

  /**
   * Overlays for navigation summaries, by identity key, in one statement per
   * 500 keys. Drops the fields no summary reads (review bodies, detached PR
   * bookkeeping, and any legacy array a one-time move has not reached), so
   * their bytes never cross into JavaScript. Never a read-modify-write
   * source: writing one back would erase those fields.
   */
  private readNavigationSummaryOverlays(
    threadKeys: readonly string[],
  ): Map<string, ThreadOverlayState | undefined> {
    const result = new Map<string, ThreadOverlayState | undefined>();
    const keys = [...new Set(threadKeys)];
    for (let offset = 0; offset < keys.length; offset += 500) {
      const batch = keys.slice(offset, offset + 500);
      const rows = this.stateDb.raw.prepare(`
        SELECT json_remove(threads.payload, '$.managedReviewEntries', '$.pendingManagedReviewContextEntryIds',
          '$.detachedPrs', '$.immutableUsageActivities', '$.subAgents') AS payload
        FROM json_each(?) AS requested
        LEFT JOIN threads ON threads.thread_id = requested.value
        ORDER BY requested.key
      `).all(JSON.stringify(batch.map(encodeThreadIdentityKeyForStorage))) as Array<{ payload: string | null }>;
      const overlays = this.withPrAutoDispatchPending(rows.map((row) => row.payload === null
        ? undefined
        : normalizeThreadOverlayState(JSON.parse(row.payload) as ThreadOverlayState)));
      batch.forEach((threadKey, index) => {
        result.set(threadKey, this.codexEnvironmentLiveOutput.apply(threadKey, overlays[index]));
      });
    }
    return result;
  }

  /** Project one explicit identity without enumerating navigation membership,
   * directories, launchpads, queues, or constructing a snapshot/hash. Backend
   * metadata is a covering index read, including for legacy oversized rows.
   */
  async projectNavigationThreadDetail(params: {
    thread: AppServerThreadSummary;
    messagingBindingsByThreadKey?: Record<string, MessagingThreadBindingSummary[] | undefined>;
    queuedExecutionMode?: { mode: ThreadExecutionMode; queuedAt: number; nativeMode?: string };
    workspaceRoots?: string[];
  }): Promise<NavigationThreadSummary> {
    const thread = params.thread;
    const threadKey = buildThreadIdentityKey(thread.source, thread.id);
    const initialized = this.hasNavigationUnreadBaseline();
    const baseline = initialized ? this.stateDb.raw.prepare(
      "SELECT seen_updated_at FROM navigation_unread_baseline_threads WHERE thread_key = ?",
    ).get(threadKey) as { seen_updated_at: number | null } | undefined : undefined;
    const legacy = initialized ? undefined : this.readBackendForProjection("all");
    const known = this.navigationKnownThreadKeys(legacy?.knownThreadKeys);
    const overlay = this.withNavigationUnreadBaseline(thread, this.getThread(threadKey), baseline?.seen_updated_at ?? undefined);
    const queue = params.queuedExecutionMode;
    return materializeNavigationThreads({
      firstSnapshot: !initialized && !legacy?.lastSnapshotHash,
      previousKnownThreadKeys: known ?? (baseline ? [threadKey] : []),
      messagingBindingsByThreadKey: params.messagingBindingsByThreadKey,
      overlayByThreadKey: { [threadKey]: queue ? {
        backend: thread.source, threadId: thread.id,
        executionMode: thread.executionMode ?? "default", extraLinkedDirectories: [],
        ...overlay, queuedExecutionMode: queue.mode, queuedNativeMode: queue.nativeMode, queuedExecutionModeAt: queue.queuedAt,
      } : overlay },
      threads: this.withNavigationContextWindows([thread]),
      workspaceRoots: params.workspaceRoots,
    })[0]!;
  }

  async getThreadMetadata(identity: OwnerThreadIdentity): Promise<OwnerThreadRecord | undefined> {
    return this.readOwnerThreadMetadata(identity);
  }

  readOwnerThreadMetadata(identity: OwnerThreadIdentity): OwnerThreadRecord | undefined {
    const state = this.getThread(buildThreadIdentityKey(identity.backend, identity.threadId));
    return state ? ownerThreadRecord(state) : undefined;
  }

  async listThreadMetadata(): Promise<OwnerThreadRecord[]> {
    return this.readOwnerThreadMetadataList();
  }

  /** Match the list projection without running first-touch overlay migrations. */
  readStoredOwnerThreadMetadata(identity: OwnerThreadIdentity): OwnerThreadRecord | undefined {
    const key = encodeThreadIdentityKeyForStorage(buildThreadIdentityKey(identity.backend, identity.threadId));
    const row = this.stateDb.raw.prepare("SELECT payload FROM threads WHERE thread_id = ?").get(key) as { payload: string } | undefined;
    return row && ownerThreadRecord(JSON.parse(row.payload));
  }

  readOwnerThreadMetadataList(): OwnerThreadRecord[] {
    const rows = this.stateDb.raw.prepare("SELECT payload FROM threads ORDER BY thread_id").all() as { payload: string }[];
    return rows.map((row) => ownerThreadRecord(JSON.parse(row.payload)));
  }

  /** Transfer one clone-qualified stack lead without overwriting another
   * stack assignment or leaving two owners after a restart. */
  setStackLead(stackKey: string, lead: OwnerThreadIdentity): void {
    this.stateDb.raw.transaction(() => {
      const leadKey = buildThreadIdentityKey(lead.backend, lead.threadId);
      const rows = this.stateDb.raw.prepare(
        "SELECT payload FROM threads WHERE EXISTS (SELECT 1 FROM json_each(threads.payload, '$.stackLead') WHERE value = ?)",
      ).all(stackKey) as { payload: string }[];
      for (const { payload } of rows) {
        const owner = JSON.parse(payload) as ThreadOverlayState;
        if (buildThreadIdentityKey(owner.backend, owner.threadId) !== leadKey) {
          this.mergeOwnerThreadMetadata(owner, { stackLead: owner.stackLead?.filter((key) => key !== stackKey) });
        }
      }
      const current = this.getThread(leadKey);
      if (!current?.stackLead?.includes(stackKey)) {
        this.mergeOwnerThreadMetadata(lead, { stackLead: [...current?.stackLead ?? [], stackKey] });
      }
    }).immediate();
  }

  moveStackLead(previous: string, next: string): void {
    if (previous === next) return;
    this.stateDb.raw.transaction(() => {
      const result = this.stateDb.raw.prepare(
        "SELECT payload FROM threads WHERE EXISTS (SELECT 1 FROM json_each(threads.payload, '$.stackLead') WHERE value = ?)",
      ).get(previous) as { payload: string } | undefined;
      if (!result) return;
      const owner = JSON.parse(result.payload) as ThreadOverlayState;
      this.setStackLead(next, owner);
      const current = this.getThread(buildThreadIdentityKey(owner.backend, owner.threadId));
      this.mergeOwnerThreadMetadata(owner, { stackLead: current?.stackLead?.filter((key) => key !== previous) });
    }).immediate();
  }

  markStackUpdateUnread(thread: OwnerThreadIdentity, updatedAt: number): number | undefined {
    return this.stateDb.raw.transaction(() => {
      const current = this.getThread(buildThreadIdentityKey(thread.backend, thread.threadId));
      if (updatedAt <= 0 || (current?.lastSeenUpdatedAt !== undefined && current.lastSeenUpdatedAt < updatedAt)) return undefined;
      const seenUpdatedAt = updatedAt - 1;
      this.mergeOwnerThreadMetadata(thread, { seenUpdatedAt });
      return seenUpdatedAt;
    }).immediate();
  }

  readUnreadBaseline(): Readonly<Record<string, number>> {
    return structuredClone(this.readNavigationUnreadBaseline()?.seenUpdatedAt ?? {});
  }

  async updateThreadMetadata(identity: OwnerThreadIdentity, patch: OwnerThreadMetadataPatch): Promise<OwnerThreadRecord> {
    return this.mergeOwnerThreadMetadata(identity, patch);
  }

  mergeOwnerThreadMetadata(identity: OwnerThreadIdentity, patch: OwnerThreadMetadataPatch): OwnerThreadRecord {
    return this.stateDb.raw.transaction(() => {
      const key = buildThreadIdentityKey(identity.backend, identity.threadId);
      const current = this.getThread(key);
      const record = current ? ownerThreadRecord(current) : undefined;
      const next = patchOwnerThreadMetadata(record, identity, patch);
      if (!record || !sameJson(record, next)) {
        const state: OwnerThreadOverlay = {
          ...current,
          ...identity,
          executionMode: current?.executionMode ?? "default",
          extraLinkedDirectories: current?.extraLinkedDirectories ?? [],
          title: next.title?.text,
          titleSource: next.title?.source,
          titleNativeName: next.title?.nativeName,
          parentThreadId: next.parent?.threadId,
          parentThreadBackend: next.parent?.backend,
          parentThreadInstanceId: next.parent?.instanceId,
        };
        for (const [field, stored] of OWNER_OVERLAY_FIELDS) {
          Object.assign(state, { [stored]: next[field] });
        }
        this.putThread(key, state);
      }
      return next;
    })();
  }

  async markThreadSeen(params: {
    backend: ThreadOverlayState["backend"];
    seenAt?: number;
    seenUpdatedAt?: number;
    threadId: string;
  }): Promise<MarkThreadSeenResponse> {
    return this.putThreadSeen(params);
  }

  /** One explicit owner action commits once, regardless of directory size. */
  markNavigationThreadsSeen(threads: readonly {
    backend: ThreadOverlayState["backend"]; threadId: string; seenUpdatedAt?: number;
  }[]): number {
    if (!threads.length) return 0;
    const seenAt = Date.now();
    return this.stateDb.raw.transaction(() => {
      for (const thread of threads) {
        const current = this.getThread(buildThreadIdentityKey(thread.backend, thread.threadId));
        // A snapshot can predate another reader. Bulk Mark Read must never
        // move that reader's watermark backward; explicit Mark Unread still can.
        const seenUpdatedAt = thread.seenUpdatedAt === undefined ? current?.lastSeenUpdatedAt
          : Math.max(thread.seenUpdatedAt, current?.lastSeenUpdatedAt ?? 0);
        this.putThreadSeen({ ...thread, seenAt, seenUpdatedAt });
      }
      return threads.length;
    })();
  }

  /**
   * Updates seen watermarks for multiple threads in one SQLite commit. Supports
   * both marking read and explicit marking unread (moving the watermark back).
   * Makes zero commits when every target is already up to date, and recomputes
   * write necessity against the fresh row inside the IMMEDIATE transaction.
   */
  markThreadsSeen(threads: readonly {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    seenAt?: number;
    seenUpdatedAt?: number;
  }[]): Array<MarkThreadSeenResponse & { changed: boolean }> {
    if (!threads.length) return [];
    const defaultSeenAt = Date.now();
    const seenNeedsWrite = (
      current: ThreadOverlayState | undefined,
      seenAt: number,
      seenUpdatedAt: number | undefined,
    ): boolean => {
      const lastSeenUpdatedAt = seenUpdatedAt ?? current?.lastSeenUpdatedAt;
      return !current
        || current.lastSeenUpdatedAt !== lastSeenUpdatedAt
        || !isStampFresh(current.lastSeenAt, seenAt)
        || (current.snoozedUntil !== undefined
          && seenAt >= current.snoozedUntil
          && (current.lastSeenAt ?? 0) < current.snoozedUntil);
    };
    const prechecked = threads.map((thread) => {
      const threadKey = buildThreadIdentityKey(thread.backend, thread.threadId);
      const current = this.getThread(threadKey);
      const seenAt = thread.seenAt ?? defaultSeenAt;
      return {
        thread,
        threadKey,
        seenAt,
        needsWrite: seenNeedsWrite(current, seenAt, thread.seenUpdatedAt),
      };
    });
    if (!prechecked.some((entry) => entry.needsWrite)) {
      return prechecked.map(({ thread, seenAt }) => ({
        backend: thread.backend,
        threadId: thread.threadId,
        seenAt,
        seenUpdatedAt: thread.seenUpdatedAt,
        changed: false,
      }));
    }
    return this.stateDb.raw.transaction(() => prechecked.map(({ thread, threadKey, seenAt }) => {
      const current = this.getThread(threadKey);
      if (!seenNeedsWrite(current, seenAt, thread.seenUpdatedAt)) {
        return {
          backend: thread.backend,
          threadId: thread.threadId,
          seenAt,
          seenUpdatedAt: thread.seenUpdatedAt,
          changed: false,
        };
      }
      return {
        ...this.putThreadSeen({ ...thread, seenAt }),
        changed: true,
      };
    })).immediate();
  }

  private putThreadSeen(params: {
    backend: ThreadOverlayState["backend"];
    seenAt?: number;
    seenUpdatedAt?: number;
    threadId: string;
  }): MarkThreadSeenResponse {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey);
    const seenAt = params.seenAt ?? Date.now();
    const lastSeenUpdatedAt = params.seenUpdatedAt ?? current?.lastSeenUpdatedAt;

    // Unread is the watermark alone. `lastSeenAt` dates activity for archive
    // retention and also clears a woken thread's "Woke" marker once
    // `seenAt >= snoozedUntil`, so always advance it when a woken thread is
    // seen for the first time since waking.
    if (
      !current
      || current.lastSeenUpdatedAt !== lastSeenUpdatedAt
      || !isStampFresh(current.lastSeenAt, seenAt)
      || (current.snoozedUntil !== undefined
        && seenAt >= current.snoozedUntil
        && (current.lastSeenAt ?? 0) < current.snoozedUntil)
    ) {
      this.putThread(threadKey, {
        ...(current ?? {}),
        backend: params.backend,
        threadId: params.threadId,
        executionMode: current?.executionMode ?? "default",
        lastSeenAt: seenAt,
        lastSeenUpdatedAt,
        extraLinkedDirectories: current?.extraLinkedDirectories ?? [],
      });
    }

    return {
      backend: params.backend,
      threadId: params.threadId,
      seenAt,
      seenUpdatedAt: params.seenUpdatedAt,
    };
  }

  async setThreadWorktreeRegistration(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    worktreePath: string;
    registration?: NonNullable<ThreadOverlayState["worktreeRegistrations"]>[number];
  }): Promise<void> {
    const key = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(key) ?? {
      backend: params.backend, threadId: params.threadId,
      executionMode: "default" as const, extraLinkedDirectories: [],
    };
    const registrations = current.worktreeRegistrations ?? [];
    const next = [...registrations.filter((entry) => entry.worktreePath !== params.worktreePath),
      ...(params.registration ? [params.registration] : [])];
    if (JSON.stringify(registrations) === JSON.stringify(next)) return;
    this.putThread(key, { ...current, worktreeRegistrations: next });
  }

  async addLinkedDirectory(params: {
    backend: ThreadOverlayState["backend"];
    directory: LinkedDirectorySummary;
    threadId: string;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const nextState: ThreadOverlayState = {
      ...current,
      extraLinkedDirectories: [
        ...current.extraLinkedDirectories.filter(
          (directory) => !linkedDirectoriesEquivalent(directory, params.directory),
        ),
        params.directory,
      ],
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async removeLinkedDirectory(params: {
    backend: ThreadOverlayState["backend"];
    directory: LinkedDirectorySummary;
    threadId: string;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const nextState: ThreadOverlayState = {
      ...current,
      extraLinkedDirectories: current.extraLinkedDirectories.filter(
        (directory) => !linkedDirectoriesEquivalent(directory, params.directory),
      ),
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async replaceWorkspaceLinkedDirectory(params: {
    resetProjectState?: boolean;
    backend: ThreadOverlayState["backend"];
    directory: LinkedDirectorySummary;
    gitBranch?: string;
    threadId: string;
    /** A worktree the thread is leaving on disk but still owns. */
    retainWorktree?: LinkedDirectorySummary;
    /** Directory enrichment repairs one checkout; it must not detach siblings. */
    preserveOtherWorktrees?: boolean;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const { retainedWorktrees: previousRetained, ...current } = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    // A thread that moves back into a retained worktree uses it again.
    const retainedWorktrees = [
      ...(previousRetained ?? []).filter((directory) =>
        !sameWorktreeCheckout(directory, params.directory)
        && !(params.retainWorktree && sameWorktreeCheckout(directory, params.retainWorktree))),
      ...(params.retainWorktree && !sameWorktreeCheckout(params.retainWorktree, params.directory)
        ? [params.retainWorktree]
        : []),
    ];
    const otherDirectories = current.extraLinkedDirectories.filter((directory) => {
      if (directory.id === params.directory.id) return false;
      if (isHandoffDirectory(directory)) return false;
      if (params.preserveOtherWorktrees
        && directory.worktreePath?.trim()
        && params.directory.worktreePath?.trim()) {
        return !sameWorktreeCheckout(directory, params.directory);
      }
      return directory.path !== params.directory.path;
    });
    // Implicit workspace moves select the first worktree. The relationship
    // being repaired belongs to the primary cwd, ahead of preserved siblings.
    const nextDirectories = params.preserveOtherWorktrees
      ? [params.directory, ...otherDirectories]
      : [...otherDirectories, params.directory];
    const nextState: ThreadOverlayState = {
      ...current,
      gitBranch: params.gitBranch ?? current.gitBranch,
      observedGitBranch: params.gitBranch ?? current.observedGitBranch,
      extraLinkedDirectories: nextDirectories,
      ...(retainedWorktrees.length > 0 ? { retainedWorktrees } : {}),
      ...(params.resetProjectState ? {
        // The handoff origin remains historical provenance; these fields own
        // the current group, which ends when the conversation moves projects.
        parentThreadId: undefined,
        parentThreadBackend: undefined,
        parentThreadInstanceId: undefined,
        codexEnvironmentRuntime: undefined,
        retainedBranchDriftPairs: undefined,
        gitBranch: params.gitBranch,
        observedGitBranch: params.gitBranch,
      } : {}),
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async getThreadExecutionMode(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
  }): Promise<ThreadExecutionMode> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    return this.getThread(threadKey)?.executionMode ?? "default";
  }

  async getThreadOverlayState(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
  }): Promise<ThreadOverlayState | undefined> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    return this.withUnwrittenPrsFetchedAt(threadKey, this.getThread(threadKey));
  }

  /** Keep a multi-hop parent lookup on one SQLite snapshot, including across
   * writes by other profile owners. Do not hydrate or migrate full overlays. */
  readThreadParentSnapshot<T>(inspect: (lookup: (ref: OwnerThreadIdentity) => Pick<
    ThreadOverlayState, "backend" | "threadId" | "parentThreadId" | "parentThreadBackend"
      | "parentThreadInstanceId" | "archiveTombstonedAt"
  > | undefined) => T): T {
    const db = this.stateDb.raw;
    const read = db.prepare(`
      SELECT json_extract(payload, '$.backend') AS backend,
             json_extract(payload, '$.threadId') AS threadId,
             json_extract(payload, '$.parentThreadId') AS parentThreadId,
             json_extract(payload, '$.parentThreadBackend') AS parentThreadBackend,
             json_extract(payload, '$.parentThreadInstanceId') AS parentThreadInstanceId,
             json_extract(payload, '$.archiveTombstonedAt') AS archiveTombstonedAt
      FROM threads WHERE thread_id = ?
    `);
    return db.transaction(() => inspect(({ backend, threadId }) => {
      const key = encodeThreadIdentityKeyForStorage(buildThreadIdentityKey(backend, threadId));
      const row = read.get(key) as {
        backend: ThreadOverlayState["backend"]; threadId: string;
        parentThreadId: string | null; parentThreadBackend: ThreadOverlayState["backend"] | null;
        parentThreadInstanceId: string | null; archiveTombstonedAt: number | null;
      } | undefined;
      return row && {
        backend: row.backend, threadId: row.threadId,
        parentThreadId: row.parentThreadId ?? undefined,
        parentThreadBackend: row.parentThreadBackend ?? undefined,
        parentThreadInstanceId: row.parentThreadInstanceId ?? undefined,
        archiveTombstonedAt: row.archiveTombstonedAt ?? undefined,
      };
    }))();
  }

  readThreadSettlementPlacement(params: { backend: ThreadOverlayState["backend"]; threadId: string }): Pick<
    ThreadOverlayState, "settledAt" | "pinnedRank" | "parentThreadId" | "parentThreadBackend" | "parentThreadInstanceId"
  > | undefined {
    const key = encodeThreadIdentityKeyForStorage(buildThreadIdentityKey(params.backend, params.threadId));
    const row = this.stateDb.raw.prepare(`
      SELECT json_extract(payload, '$.settledAt') AS settledAt,
             json_extract(payload, '$.pinnedRank') AS pinnedRank,
             json_extract(payload, '$.parentThreadId') AS parentThreadId,
             json_extract(payload, '$.parentThreadBackend') AS parentThreadBackend,
             json_extract(payload, '$.parentThreadInstanceId') AS parentThreadInstanceId
      FROM threads WHERE thread_id = ?
    `).get(key) as {
      settledAt: number | null; pinnedRank: string | null; parentThreadId: string | null;
      parentThreadBackend: ThreadOverlayState["backend"] | null; parentThreadInstanceId: string | null;
    } | undefined;
    return row && {
      settledAt: row.settledAt ?? undefined, pinnedRank: row.pinnedRank ?? undefined,
      parentThreadId: row.parentThreadId ?? undefined, parentThreadBackend: row.parentThreadBackend ?? undefined,
      parentThreadInstanceId: row.parentThreadInstanceId ?? undefined,
    };
  }

  private withUnwrittenPrsFetchedAt(
    threadKey: string,
    overlay: ThreadOverlayState | undefined,
  ): ThreadOverlayState | undefined {
    const unwritten = this.unwrittenPrsFetchedAt.get(threadKey);
    return overlay && unwritten !== undefined && unwritten > (overlay.prsFetchedAt ?? -Infinity)
      ? { ...overlay, prsFetchedAt: unwritten }
      : overlay;
  }

  /**
   * Persist the immutable repository resolution for an ACP worktree thread.
   * The mapping from a tool-managed worktree cwd to its parent repository is
   * derived once (by following the worktree's `.git` link — no git process)
   * and stored here so later thread-list reads reuse it instead of re-touching
   * the filesystem. `cwd` is retained so a session rebind to a different
   * workspace invalidates the cache. See `acpWorktreeDirectory` on
   * `ThreadOverlayState`.
   */
  async setAcpWorktreeDirectory(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    cwd: string;
    directory: LinkedDirectorySummary;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const nextState: ThreadOverlayState = {
      ...current,
      acpWorktreeDirectory: { cwd: params.cwd, directory: params.directory },
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  /**
   * Append one finalized usage activity to the thread's `thread_usage_activities`
   * rows. One small row, never the overlay row: the thread's overlay row is
   * written only when it does not exist yet, as the array's first entry used to
   * create it.
   */
  async persistThreadUsageActivity(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    activity: AppServerThreadActivityEntry;
  }): Promise<{ persisted: boolean }> {
    if (
      !params.activity.id.startsWith("live-turn-usage-") &&
      !params.activity.summary.startsWith("Turn usage:") &&
      !params.activity.summary.startsWith("Monitor usage:")
    ) {
      return { persisted: false };
    }
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const storageKey = encodeThreadIdentityKeyForStorage(threadKey);
    // The array's retained ids decided duplicates; move it before deciding.
    this.usageActivityTable.moveLegacyActivities(storageKey);
    const persisted = this.stateDb.raw.transaction(() => {
      const stored = this.usageActivityTable.append(storageKey, params.activity);
      if (stored && !this.stateDb.raw.prepare("SELECT 1 FROM threads WHERE thread_id = ?").get(storageKey)) {
        this.putThread(threadKey, {
          backend: params.backend,
          threadId: params.threadId,
          executionMode: "default",
          extraLinkedDirectories: [],
        });
      }
      return stored;
    })();
    return { persisted };
  }

  /**
   * The newest `MAX_IMMUTABLE_USAGE_ACTIVITY_ENTRIES` usage activities per
   * thread, oldest first. Threads with none are absent.
   */
  async readThreadUsageActivities(params: {
    backend: ThreadOverlayState["backend"];
    threadIds: string[];
  }): Promise<Record<string, AppServerThreadActivityEntry[]>> {
    const ids = [...new Set(params.threadIds)];
    const keyById = new Map(ids.map((id) => [
      id,
      encodeThreadIdentityKeyForStorage(buildThreadIdentityKey(params.backend, id)),
    ]));
    for (const key of keyById.values()) this.usageActivityTable.moveLegacyActivities(key);
    const byKey = this.usageActivityTable.list([...keyById.values()]);
    return Object.fromEntries(ids.flatMap((id) => {
      const activities = byKey.get(keyById.get(id)!);
      return activities ? [[id, activities]] : [];
    }));
  }

  /** The thread's first retained usage activity for one turn, from the turn index. */
  async readThreadUsageActivityForTurn(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    turnId: string;
  }): Promise<AppServerThreadActivityEntry | undefined> {
    const storageKey = encodeThreadIdentityKeyForStorage(
      buildThreadIdentityKey(params.backend, params.threadId),
    );
    this.usageActivityTable.moveLegacyActivities(storageKey);
    return this.usageActivityTable.getForTurn(storageKey, params.turnId);
  }

  /**
   * The overlay fields live token-usage pricing reads, projected in SQLite.
   * `thread/tokenUsage/updated` arrives several times per turn; it must not
   * parse and materialize the whole overlay row to read these.
   */
  async readThreadUsageSettings(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
  }): Promise<ThreadUsageSettings | undefined> {
    const row = this.stateDb.raw.prepare(`SELECT
        json_extract(payload, '$.model') AS model,
        json_extract(payload, '$.reasoningEffort') AS reasoning_effort,
        json_extract(payload, '$.serviceTier') AS service_tier,
        json_type(payload, '$.fastMode') AS fast_mode,
        json_extract(payload, '$.forkSourceThreadId') AS fork_source_thread_id,
        json_type(payload, '$.forkBaselineCaptured') AS fork_baseline_captured
      FROM threads WHERE thread_id = ?`).get(encodeThreadIdentityKeyForStorage(
      buildThreadIdentityKey(params.backend, params.threadId),
    )) as {
      model: unknown; reasoning_effort: unknown; service_tier: unknown; fast_mode: string | null;
      fork_source_thread_id: unknown; fork_baseline_captured: string | null;
    } | undefined;
    if (!row) return undefined;
    const text = (value: unknown) => typeof value === "string" ? value : undefined;
    const flag = (type: string | null) => type === "true" ? true : type === "false" ? false : undefined;
    return {
      model: text(row.model),
      reasoningEffort: text(row.reasoning_effort),
      serviceTier: text(row.service_tier),
      fastMode: flag(row.fast_mode),
      forkSourceThreadId: text(row.fork_source_thread_id),
      forkBaselineCaptured: flag(row.fork_baseline_captured),
    };
  }

  /**
   * The one-time move of usage activities out of `threads.payload`, in
   * slices of about `byteBudget` payload bytes with the event loop free
   * between them. A no-op once the profile's marker is set.
   */
  async moveLegacyThreadUsageActivities(options?: {
    byteBudget?: number;
    yieldBetweenSlices?: () => Promise<void>;
  }): Promise<{ slices: number }> {
    return await this.runLegacyPayloadMove(
      () => this.usageActivityTable.isMoveComplete(),
      (cursor, byteBudget) => this.usageActivityTable.moveLegacyActivitiesSlice(cursor, byteBudget),
      options,
    );
  }

  async upsertManagedReviewEntry(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    entry: NonNullable<ThreadOverlayState["managedReviewEntries"]>[number];
    pendingContext?: boolean;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const existingEntries = current.managedReviewEntries ?? [];
    const existingIndex = existingEntries.findIndex(
      (entry) => entry.id === params.entry.id,
    );
    const nextEntries = [...existingEntries];
    if (existingIndex === -1) {
      nextEntries.push(params.entry);
    } else {
      nextEntries[existingIndex] = params.entry;
    }
    const nextState: ThreadOverlayState = {
      ...current,
      managedReviewEntries: nextEntries.slice(-MAX_MANAGED_REVIEW_ENTRIES),
    };
    const retainedEntryIds = new Set(
      nextState.managedReviewEntries?.map((entry) => entry.id) ?? [],
    );
    const pendingContextEntryIds = [
      ...(current.pendingManagedReviewContextEntryIds ?? []),
      ...(params.pendingContext ? [params.entry.id] : []),
    ].filter(
      (id, index, ids) =>
        retainedEntryIds.has(id) && ids.indexOf(id) === index,
    );
    nextState.pendingManagedReviewContextEntryIds =
      pendingContextEntryIds.length > 0
        ? pendingContextEntryIds
        : undefined;
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async consumeManagedReviewContexts(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    entryIds: string[];
  }): Promise<ThreadOverlayState | undefined> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey);
    if (!current || params.entryIds.length === 0) {
      return current;
    }
    const consumed = new Set(params.entryIds);
    const remaining = (current.pendingManagedReviewContextEntryIds ?? [])
      .filter((id) => !consumed.has(id));
    const nextState: ThreadOverlayState = {
      ...current,
      pendingManagedReviewContextEntryIds:
        remaining.length > 0 ? remaining : undefined,
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async upsertThreadUsageLine(params: {
    line: ThreadUsageLineRecord;
    fromReplay?: boolean;
  }): Promise<{ line: ThreadUsageLineRecord; summary: ThreadPricingSummary }> {
    const { lines, summaries } = await this.upsertThreadUsageLines({
      lines: [params.line],
      fromReplay: params.fromReplay,
    });
    const line = lines[0];
    if (!line) {
      throw new Error("Thread usage line batch did not persist its input");
    }
    const summary = summaries.find(
      (candidate) =>
        candidate.backend === line.backend
        && candidate.currency === line.currency
        && candidate.provider === line.provider
        && candidate.threadId === (line.parentThreadId ?? line.threadId),
    );
    if (!summary) {
      throw new Error(
        `Thread usage line ${line.usageLineId} did not produce a pricing summary`,
      );
    }
    return { line, summary };
  }

  /**
   * Persist the latest value for every distinct usage line under one sqlite
   * transaction. Callers may pass repeated ids; later entries win before any
   * statement runs, and affected pricing summaries reflect the same transaction.
   */
  async upsertThreadUsageLines(params: {
    lines: ThreadUsageLineRecord[];
    fromReplay?: boolean;
    acpCompletions?: AcpUsageTurnCompletion[];
    limitObservations?: Record<string, UsageLimitObservation>;
  }): Promise<{
    lines: ThreadUsageLineRecord[];
    summaries: ThreadPricingSummary[];
  }> {
    const latestLinesById = new Map<string, ThreadUsageLineRecord>();
    for (const line of params.lines) {
      latestLinesById.set(line.usageLineId, line);
    }
    if (latestLinesById.size === 0) {
      return { lines: [], summaries: [] };
    }

    const now = Date.now();
    const lines = [...latestLinesById.values()].map((line) =>
      repriceTokenUsageLine(normalizeThreadUsageLine(line, now)),
    );
    const db = this.stateDb.raw;
    const ledgerVersions = !db.inTransaction ? sqliteUsageLedgerVersions(db) : undefined;
    // Finalized rows and summaries are immutable to this path. A fully stale
    // batch is read-only and must not open even an empty SQLite transaction.
    const finalizedBatch = lines.map((line) => this.readProtectedThreadUsageSync(line));
    if (
      !params.acpCompletions?.length
      && !params.limitObservations
      && finalizedBatch.every((entry) => entry !== undefined)
      && finalizedBatch.every((entry, index) =>
        !enrichProtectedThreadUsage(entry.line, lines[index]!),
      )
    ) {
      const summaries = new Map<string, ThreadPricingSummary>();
      for (const entry of finalizedBatch) {
        const summary = entry.summary;
        summaries.set(JSON.stringify([
          summary.provider, summary.backend, summary.threadId, summary.currency,
        ]), summary);
      }
      return {
        lines: finalizedBatch.map((entry) => entry.line),
        summaries: [...summaries.values()],
      };
    }
    const summaryTargets = new Map<
      string,
      {
        backend: string;
        currency: string;
        provider: string;
        threadId: string;
        updatedAt: number;
      }
    >();
    const queueSummary = (target: {
      backend: string;
      currency: string;
      provider: string;
      threadId: string;
      updatedAt: number;
    }): void => {
      summaryTargets.set(
        JSON.stringify([
          target.provider,
          target.backend,
          target.threadId,
          target.currency,
        ]),
        target,
      );
    };
    const unchangedSummaries = new Map<string, ThreadPricingSummary>();
    let preserveLiveSelect: BetterSqlite3.Statement | undefined;
    let preserveLiveUpdate: BetterSqlite3.Statement | undefined;
    let supersedeLiveUpdate: BetterSqlite3.Statement | undefined;
    let usageTurnUpsert: BetterSqlite3.Statement | undefined;
    let usageLineUpsert: BetterSqlite3.Statement | undefined;
    let liveUsageLineUpdate: BetterSqlite3.Statement | undefined;
    let liveUsageLineTouch: BetterSqlite3.Statement | undefined;
    let usageCheckpointInsert: BetterSqlite3.Statement | undefined;
    let anyMutation = false;
    const singleTurnMemoCandidates = new Map<string, { threadId: string; turnId: string } | null>();
    const stagedBoundaryMemos = new Map<string, {
      turnId: string;
      baseline: number;
      cumulativeTotalTokens: number;
      totalTokensPositive: boolean;
      ledgerVersion: number;
      dataVersion: number;
    }>();
    const upsertLine = (
      inputLine: ThreadUsageLineRecord,
    ): ThreadUsageLineRecord => {
      let line = inputLine;
      const finalized = this.readProtectedThreadUsageSync(line);
      if (finalized) {
        const enriched = enrichProtectedThreadUsage(finalized.line, inputLine);
        if (!enriched) {
          const summary = finalized.summary;
          unchangedSummaries.set(JSON.stringify([
            summary.provider, summary.backend, summary.threadId, summary.currency,
          ]), summary);
          return finalized.line;
        }
        // Only allowlisted metadata was copied. All identity, token, replay,
        // and finalized price fields still come from the authoritative row.
        line = enriched;
      }
      if (this.boundPrecedingThreadUsageSync(line, ledgerVersions, stagedBoundaryMemos)) {
        anyMutation = true;
      }
      const existingRow = this.selectThreadUsageLineSync(line.usageLineId);
      const existing = existingRow && threadUsageLineFromRow(existingRow);
      if (existing && !finalized) {
        line = mergeThreadUsageLineForUpsert(line, existing);
      }
      // Codex hydration records expose either the last request or the
      // thread-cumulative total. Neither can replace an already-attributed
      // live turn aggregate without undercounting or charging prior turns.
      // Keep the turn line authoritative while still letting the hydration
      // write refresh shared turn timing and settings below.
      const preservedLiveTurnAggregate =
        (line.source === "hydration" || line.source === "backfill") &&
        line.turnId &&
        line.scope !== "turn"
          ? ((preserveLiveSelect ??= this.stateDb.raw.prepare(
                `SELECT usage_line_id
                 FROM thread_usage_lines
                 WHERE provider = ?
                   AND backend = ?
                   AND thread_id = ?
                   AND turn_id = ?
                   AND source = 'live'
                   AND scope = 'turn'
                   AND (turn_usage_attributed IS NULL OR turn_usage_attributed = 1)
                 ORDER BY updated_at DESC
                 LIMIT 1`,
              )).get(
                line.provider,
                line.backend,
                line.threadId,
                line.turnId,
              ) as { usage_line_id: string } | undefined)
          : undefined;
      let supersededOtherRows = false;
      if (preservedLiveTurnAggregate) {
        const needsSupersede = Boolean(
          prepareSqliteRead(
            this.stateDb.raw,
            `SELECT 1
             FROM thread_usage_lines
             WHERE provider = ?
               AND backend = ?
               AND thread_id = ?
               AND turn_id = ?
               AND (
                 (usage_line_id = ? AND status != 'pending')
                 OR (
                   usage_line_id != ?
                   AND (source = 'hydration' OR source = 'backfill')
                   AND status != 'superseded'
                 )
               )
             LIMIT 1`,
          ).get(
            line.provider,
            line.backend,
            line.threadId,
            line.turnId,
            preservedLiveTurnAggregate.usage_line_id,
            preservedLiveTurnAggregate.usage_line_id,
          ),
        );
        if (needsSupersede) {
          const { changes } = (preserveLiveUpdate ??= this.stateDb.raw.prepare(
            `UPDATE thread_usage_lines
             SET status = CASE
                   WHEN usage_line_id = ? THEN 'pending'
                   ELSE 'superseded'
                 END,
                 updated_at = ?
             WHERE provider = ?
               AND backend = ?
               AND thread_id = ?
               AND turn_id = ?
               AND (
                 (usage_line_id = ? AND status != 'pending')
                 OR (usage_line_id != ? AND (source = 'hydration' OR source = 'backfill') AND status != 'superseded')
               )`,
          )).run(
            preservedLiveTurnAggregate.usage_line_id,
            now,
            line.provider,
            line.backend,
            line.threadId,
            line.turnId,
            preservedLiveTurnAggregate.usage_line_id,
            preservedLiveTurnAggregate.usage_line_id,
          );
          if (changes > 0) {
            supersededOtherRows = true;
            anyMutation = true;
          }
        }
        line = { ...line, status: "superseded" };
      } else if (
        (line.source === "hydration" || line.source === "backfill") &&
        line.turnId
      ) {
        const hasLiveToSupersede = Boolean(
          prepareSqliteRead(
            this.stateDb.raw,
            `SELECT 1
             FROM thread_usage_lines
             WHERE provider = ?
               AND backend = ?
               AND thread_id = ?
               AND turn_id = ?
               AND source = 'live'
               AND status != 'superseded'
               AND usage_line_id != ?
             LIMIT 1`,
          ).get(
            line.provider,
            line.backend,
            line.threadId,
            line.turnId,
            line.usageLineId,
          ),
        );
        if (hasLiveToSupersede) {
          const { changes } = (supersedeLiveUpdate ??= this.stateDb.raw.prepare(
            `UPDATE thread_usage_lines
             SET status = 'superseded', updated_at = ?
             WHERE provider = ?
               AND backend = ?
               AND thread_id = ?
               AND turn_id = ?
               AND source = 'live'
               AND status != 'superseded'
               AND usage_line_id != ?`,
          )).run(
            now,
            line.provider,
            line.backend,
            line.threadId,
            line.turnId,
            line.usageLineId,
          );
          if (changes > 0) {
            supersededOtherRows = true;
            anyMutation = true;
          }
        }
      }
      const limitObservation = params.limitObservations?.[line.usageLineId];
      const rowParams: Record<string, unknown> = {
        ...toThreadUsageLineRowParams(line),
        rateLimitSnapshot: limitObservation ? JSON.stringify(limitObservation) : null,
      };
      // A billing refresh usually leaves turn metadata unchanged. Avoid
      // touching the turn and its indexes for an updated_at-only refresh.
      // Turn-less OpenAI Decisions monitor batches carry no turn metadata;
      // omitting their turn row avoids dead rows and index writes.
      const turnChanges = rowParams.usageTurnId !== null
        ? (usageTurnUpsert ??= this.stateDb.raw.prepare(
            `INSERT INTO thread_usage_turns (
            usage_turn_id,
            provider,
            backend,
            thread_id,
            parent_thread_id,
            turn_id,
            model,
            reasoning_effort,
            service_tier,
            fast_mode,
            settings_source,
            settings_confidence,
            started_at,
            completed_at,
            observed_at,
            observed_cold_replay_count,
            observed_cold_replay_uncached_tokens,
            observed_hot_replay_cached_tokens,
            observed_hot_replay_count,
            final_context_tokens,
            peak_context_tokens,
            model_context_window,
            rate_limit_snapshot,
            updated_at
          ) VALUES (
            @usageTurnId,
            @provider,
            @backend,
            @threadId,
            @parentThreadId,
            @turnId,
            @model,
            @reasoningEffort,
            @serviceTier,
            @fastMode,
            @settingsSource,
            @settingsConfidence,
            @startedAt,
            @completedAt,
            @createdAt,
            @observedColdReplayCount,
            @observedColdReplayUncachedTokens,
            @observedHotReplayCachedTokens,
            @observedHotReplayCount,
            @finalContextTokens,
            @peakContextTokens,
            @modelContextWindow,
            @rateLimitSnapshot,
            @updatedAt
          )
          ON CONFLICT(usage_turn_id) DO UPDATE SET
            provider = excluded.provider,
            backend = excluded.backend,
            thread_id = excluded.thread_id,
            parent_thread_id = excluded.parent_thread_id,
            turn_id = excluded.turn_id,
            model = COALESCE(excluded.model, thread_usage_turns.model),
            reasoning_effort = COALESCE(excluded.reasoning_effort, thread_usage_turns.reasoning_effort),
            service_tier = COALESCE(excluded.service_tier, thread_usage_turns.service_tier),
            fast_mode = COALESCE(excluded.fast_mode, thread_usage_turns.fast_mode),
            settings_source = CASE
              WHEN excluded.settings_source IS NULL OR excluded.settings_source = 'unknown'
                THEN thread_usage_turns.settings_source
              ELSE excluded.settings_source
            END,
            settings_confidence = CASE
              WHEN excluded.settings_confidence IS NULL OR excluded.settings_confidence = 'unknown'
                THEN thread_usage_turns.settings_confidence
              ELSE excluded.settings_confidence
            END,
            started_at = CASE
              WHEN thread_usage_turns.started_at IS NULL THEN excluded.started_at
              WHEN excluded.started_at IS NULL THEN thread_usage_turns.started_at
              ELSE MIN(thread_usage_turns.started_at, excluded.started_at)
            END,
            completed_at = COALESCE(excluded.completed_at, thread_usage_turns.completed_at),
            completed_at_inferred = CASE
              WHEN excluded.completed_at IS NULL THEN thread_usage_turns.completed_at_inferred
            END,
            observed_at = MIN(thread_usage_turns.observed_at, excluded.observed_at),
            -- Observation-derived tallies are absent on transcript-hydration
            -- lines (the Codex transcript can't reproduce them). COALESCE keeps a
            -- previously-observed tally when a hydration line (NULL params) later
            -- refreshes the turn metadata, so the count survives thread re-read.
            observed_cold_replay_count = COALESCE(excluded.observed_cold_replay_count, thread_usage_turns.observed_cold_replay_count),
            observed_cold_replay_uncached_tokens = COALESCE(excluded.observed_cold_replay_uncached_tokens, thread_usage_turns.observed_cold_replay_uncached_tokens),
            observed_hot_replay_cached_tokens = COALESCE(excluded.observed_hot_replay_cached_tokens, thread_usage_turns.observed_hot_replay_cached_tokens),
            observed_hot_replay_count = COALESCE(excluded.observed_hot_replay_count, thread_usage_turns.observed_hot_replay_count),
            final_context_tokens = COALESCE(excluded.final_context_tokens, thread_usage_turns.final_context_tokens),
            peak_context_tokens = CASE
              WHEN excluded.peak_context_tokens IS NULL THEN thread_usage_turns.peak_context_tokens
              WHEN thread_usage_turns.peak_context_tokens IS NULL THEN excluded.peak_context_tokens
              ELSE MAX(thread_usage_turns.peak_context_tokens, excluded.peak_context_tokens)
            END,
            model_context_window = COALESCE(excluded.model_context_window, thread_usage_turns.model_context_window),
            rate_limit_snapshot = COALESCE(thread_usage_turns.rate_limit_snapshot, excluded.rate_limit_snapshot),
            updated_at = excluded.updated_at
          WHERE (thread_usage_turns.provider, thread_usage_turns.backend, thread_usage_turns.thread_id,
              thread_usage_turns.parent_thread_id, thread_usage_turns.turn_id)
            IS NOT (excluded.provider, excluded.backend, excluded.thread_id, excluded.parent_thread_id, excluded.turn_id)
            OR (excluded.model IS NOT NULL AND thread_usage_turns.model IS NOT excluded.model)
            OR (excluded.reasoning_effort IS NOT NULL AND thread_usage_turns.reasoning_effort IS NOT excluded.reasoning_effort)
            OR (excluded.service_tier IS NOT NULL AND thread_usage_turns.service_tier IS NOT excluded.service_tier)
            OR (excluded.fast_mode IS NOT NULL AND thread_usage_turns.fast_mode IS NOT excluded.fast_mode)
            OR (excluded.settings_source != 'unknown' AND thread_usage_turns.settings_source IS NOT excluded.settings_source)
            OR (excluded.settings_confidence != 'unknown' AND thread_usage_turns.settings_confidence IS NOT excluded.settings_confidence)
            OR (excluded.started_at IS NOT NULL AND (thread_usage_turns.started_at IS NULL OR excluded.started_at < thread_usage_turns.started_at))
            OR (excluded.completed_at IS NOT NULL AND (thread_usage_turns.completed_at IS NOT excluded.completed_at OR thread_usage_turns.completed_at_inferred IS NOT NULL))
            OR excluded.observed_at < thread_usage_turns.observed_at
            OR (excluded.observed_cold_replay_count IS NOT NULL AND thread_usage_turns.observed_cold_replay_count IS NOT excluded.observed_cold_replay_count)
            OR (excluded.observed_cold_replay_uncached_tokens IS NOT NULL AND thread_usage_turns.observed_cold_replay_uncached_tokens IS NOT excluded.observed_cold_replay_uncached_tokens)
            OR (excluded.observed_hot_replay_cached_tokens IS NOT NULL AND thread_usage_turns.observed_hot_replay_cached_tokens IS NOT excluded.observed_hot_replay_cached_tokens)
            OR (excluded.observed_hot_replay_count IS NOT NULL AND thread_usage_turns.observed_hot_replay_count IS NOT excluded.observed_hot_replay_count)
            OR (excluded.final_context_tokens IS NOT NULL AND thread_usage_turns.final_context_tokens IS NOT excluded.final_context_tokens)
            OR (excluded.peak_context_tokens IS NOT NULL AND (thread_usage_turns.peak_context_tokens IS NULL OR excluded.peak_context_tokens > thread_usage_turns.peak_context_tokens))
            OR (excluded.model_context_window IS NOT NULL AND thread_usage_turns.model_context_window IS NOT excluded.model_context_window)
            OR (excluded.rate_limit_snapshot IS NOT NULL AND thread_usage_turns.rate_limit_snapshot IS NULL)`,
          )).run(rowParams).changes
        : 0;
      if (turnChanges > 0) anyMutation = true;

      let wroteLine = false;
      if (existingRow && usageLineBindingsMatch(existingRow, rowParams, THREAD_USAGE_LINE_STABLE_BINDINGS)) {
        const changedReplayTally = THREAD_USAGE_LINE_REPLAY_BINDINGS.some(([column, parameter]) =>
          rowParams[parameter] !== null && existingRow[column] !== rowParams[parameter],
        );
        if (changedReplayTally || !usageLineBindingsMatch(existingRow, rowParams, THREAD_USAGE_LINE_ACCOUNTING_BINDINGS)) {
          (liveUsageLineUpdate ??= this.stateDb.raw.prepare(UPDATE_LIVE_THREAD_USAGE_SQL)).run(rowParams);
          wroteLine = true;
        } else if (
          line.source === "live" && line.scope === "turn" && line.turnId
          && !params.fromReplay && turnChanges > 0 && existingRow.updated_at !== rowParams.updatedAt
        ) {
          // Startup repair uses the line timestamp to detect recent usage.
          // A genuine metadata change is a fresh observation even when the
          // accounting values match. Exact repeats skip both writes.
          (liveUsageLineTouch ??= this.stateDb.raw.prepare(
            "UPDATE thread_usage_lines SET updated_at = @updatedAt WHERE usage_line_id = @usageLineId",
          )).run(rowParams);
          wroteLine = true;
        }
      } else if (existingRow && usageLineConflictIsNoOp(existingRow, rowParams)) {
        if (turnChanges > 0 && !params.fromReplay && existingRow.updated_at !== rowParams.updatedAt) {
          (liveUsageLineTouch ??= this.stateDb.raw.prepare(
            "UPDATE thread_usage_lines SET updated_at = @updatedAt WHERE usage_line_id = @usageLineId",
          )).run(rowParams);
          wroteLine = true;
        }
      } else {
        (usageLineUpsert ??= this.stateDb.raw.prepare(THREAD_USAGE_LINE_UPSERT_SQL)).run(rowParams);
        wroteLine = true;
      }
      // Rides this transaction, once per line per 5-minute step at most.
      if (
        wroteLine && existing && existingRow && !params.fromReplay
        && (line.scope === "turn" || line.scope === "monitor")
        && line.status !== "superseded"
        && line.totalTokens > existing.totalTokens
        && startsUsageCheckpoint(existingRow.updated_at, rowParams.updatedAt as number)
      ) {
        (usageCheckpointInsert ??= this.stateDb.raw.prepare(INSERT_USAGE_CHECKPOINT_SQL)).run(
          line.usageLineId, rowParams.updatedAt, existingRow.updated_at,
          existing.uncachedInputTokens, existing.cachedInputTokens, existing.cacheWriteInputTokens ?? 0,
          existing.outputTokens, existing.totalCostMicros,
        );
      }
      if (wroteLine) {
        anyMutation = true;
        // Updating only this turn's own row cannot create a new unbounded
        // predecessor for `turn_id != line.turnId`. Track single-turn updates
        // so we can keep the boundary memo's ledger version current after
        // summary initialization runs at the end of this transaction.
        if (ledgerVersions && line.backend === "codex" && line.scope === "turn" && line.turnId) {
          const memoKey = `${line.provider}\0${line.backend}\0${line.threadId}`;
          const prev = singleTurnMemoCandidates.get(memoKey);
          if (supersededOtherRows) {
            singleTurnMemoCandidates.set(memoKey, null);
          } else if (prev === undefined) {
            singleTurnMemoCandidates.set(memoKey, { threadId: line.threadId, turnId: line.turnId });
          } else if (prev !== null && prev.turnId !== line.turnId) {
            singleTurnMemoCandidates.set(memoKey, null);
          }
        }
      }

      if (existing?.totalTokens === 0 && line.totalTokens > 0) {
        if (this.boundPrecedingThreadUsageSync(line, ledgerVersions, stagedBoundaryMemos)) {
          anyMutation = true;
        }
      }
      if (existing) {
        const existingRollupThreadId = existing.parentThreadId ?? existing.threadId;
        const nextRollupThreadId = line.parentThreadId ?? line.threadId;
        if (
          existing.backend !== line.backend ||
          existing.provider !== line.provider ||
          existingRollupThreadId !== nextRollupThreadId ||
          existing.currency !== line.currency
        ) {
          queueSummary({
            backend: existing.backend,
            currency: existing.currency,
            provider: existing.provider,
            threadId: existingRollupThreadId,
            updatedAt: now,
          });
        }
      }

      queueSummary({
        backend: line.backend,
        currency: line.currency,
        provider: line.provider,
        threadId: line.parentThreadId ?? line.threadId,
        updatedAt: now,
      });
      // A cold replay is a full uncached context re-read, which is what a
      // compaction forces. Claim it for the compaction that preceded it so the
      // cost has a cause; rides this transaction, so it adds no commit.
      const priorColdReplayCount = existing?.observedColdReplayCount ?? 0;
      const nextColdReplayCount = line.observedColdReplayCount ?? 0;
      if (nextColdReplayCount > priorColdReplayCount) {
        const priorColdTokens =
          existing?.observedColdReplayUncachedTokens ?? 0;
        const coldTokens = line.observedColdReplayUncachedTokens !== undefined
          ? Math.max(
              0,
              line.observedColdReplayUncachedTokens - priorColdTokens,
            )
          : line.uncachedInputTokens;
        if (coldTokens > 0) {
          // Cost the cold subset, not the turn. `uncachedInputCostMicros` is
          // the whole turn's uncached spend, so pairing it with the cold-replay
          // token count overstated what the compaction cost by their ratio.
          const coldCostMicros = line.uncachedInputTokens > 0
            ? Math.round(
              line.uncachedInputCostMicros
              * (coldTokens / line.uncachedInputTokens),
            )
            : 0;
          this.attributeThreadCompactionColdReplayDeltaSync({
            backend: line.backend as AppServerBackendKind,
            costMicros: coldCostMicros,
            // Anchored to now, not `line.createdAt`: the usage line is per turn
            // and its created_at is pinned by MIN() to the turn's first flush,
            // so a marker written mid-turn always sorted after it and could
            // never be claimed by the turn it actually interrupted.
            observedAt: now,
            threadId: line.threadId,
            uncachedTokens: coldTokens,
            usageLineId: line.usageLineId,
            updatedAt: now,
          });
        }
      }
      return line;
    };

    const upsert = this.stateDb.raw.transaction(() => {
      // Establish boundaries against the durable snapshots before a coalesced
      // stale update can overwrite its predecessor earlier in the same batch.
      if (lines.length > 1) {
        for (const line of lines) {
          if (this.boundPrecedingThreadUsageSync(line, ledgerVersions, stagedBoundaryMemos)) {
            anyMutation = true;
          }
        }
      }
      for (let index = 0; index < lines.length; index += 1) {
        lines[index] = upsertLine(lines[index]!);
      }
      for (const completion of params.acpCompletions ?? []) {
        if (this.persistCompletedAcpContext(completion)) {
          anyMutation = true;
        }
      }

      const summaries = [
        ...[...unchangedSummaries.entries()]
          .filter(([key]) => !summaryTargets.has(key))
          .map(([, summary]) => summary),
        ...[...summaryTargets.values()].map((target) =>
          this.readOrInitializeThreadPricingSummarySync(target),
        ),
      ];
      if (ledgerVersions) {
        for (const [memoKey, candidate] of singleTurnMemoCandidates) {
          if (!candidate) continue;
          const memo = stagedBoundaryMemos.get(memoKey) ?? this.codexUsageBoundaryMemo.get(memoKey);
          if (memo && memo.turnId === candidate.turnId) {
            stagedBoundaryMemos.set(memoKey, {
              ...memo,
              ledgerVersion: ledgerVersions.get(candidate.threadId) ?? 0,
            });
          }
        }
      }
      return summaries;
    });

    const summaries = upsert();
    // Apply staged boundary memos only after the SQLite transaction commits,
    // and never inside a caller-owned outer transaction that could roll back.
    if (!db.inTransaction && stagedBoundaryMemos.size > 0) {
      for (const [memoKey, memo] of stagedBoundaryMemos) {
        this.codexUsageBoundaryMemo.delete(memoKey);
        this.codexUsageBoundaryMemo.set(memoKey, memo);
      }
      while (this.codexUsageBoundaryMemo.size > 512) {
        this.codexUsageBoundaryMemo.delete(this.codexUsageBoundaryMemo.keys().next().value!);
      }
    }
    if (params.fromReplay && anyMutation && summaryTargets.size) this.pricingRepairGeneration++;
    return { lines, summaries };
  }

  // Record timing separately from finalizing accounting: Codex may send a
  // legitimate token update after the terminal turn notification.
  //
  // The first observed end wins. An end the startup repair inferred is only a
  // placeholder, so an observed one replaces it.
  async completeThreadUsageTurn(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    turnId: string;
    completedAt: number;
    /** The owner's account limits at completion; rides the same UPDATE. */
    limitObservation?: UsageLimitObservation;
    acpCompletion?: AcpUsageTurnCompletion;
  }): Promise<boolean> {
    const { acpCompletion } = params;
    if (acpCompletion) {
      return this.stateDb.raw.transaction(() => {
        const contextChanged = this.persistCompletedAcpContext(acpCompletion);
        return this.completeThreadUsageTiming(params) || contextChanged;
      }).immediate();
    }
    return this.completeThreadUsageTiming(params);
  }

  private completeThreadUsageTiming(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    turnId: string;
    completedAt: number;
    limitObservation?: UsageLimitObservation;
  }): boolean {
    // The ledger link is authoritative even across provider or thread identities.
    const turn = this.stateDb.raw.prepare(
      `SELECT turn.completed_at, turn.completed_at_inferred, turn.rate_limit_snapshot FROM thread_usage_turns AS turn
        WHERE turn.backend = ? AND turn.thread_id = ? AND turn.turn_id = ?
          AND EXISTS (
            SELECT 1 FROM thread_usage_lines AS line
             WHERE line.usage_turn_id = turn.usage_turn_id
               AND line.source = 'live' AND line.scope = 'turn'
               AND line.parent_thread_id IS NULL AND line.status != 'superseded'
          )`,
    ).get(params.backend, params.threadId, params.turnId) as {
      completed_at: number | null;
      completed_at_inferred: number | null;
      rate_limit_snapshot: string | null;
    } | undefined;
    if (!turn) {
      return false;
    }
    const alreadyObservedEnd = turn.completed_at !== null && turn.completed_at_inferred !== 1;
    if (alreadyObservedEnd) {
      if (
        !params.limitObservation
        || turn.rate_limit_snapshot !== null
        || turn.completed_at !== params.completedAt
      ) {
        return false;
      }
      const result = this.stateDb.raw.prepare(
        `UPDATE thread_usage_turns
            SET rate_limit_snapshot = ?, updated_at = ?
          WHERE backend = ? AND thread_id = ? AND turn_id = ?
            AND completed_at = ? AND rate_limit_snapshot IS NULL`,
      ).run(
        JSON.stringify(params.limitObservation),
        Date.now(),
        params.backend,
        params.threadId,
        params.turnId,
        params.completedAt,
      );
      return result.changes > 0;
    }
    const result = this.stateDb.raw.prepare(
      `UPDATE thread_usage_turns
          SET completed_at = ?, completed_at_inferred = NULL, updated_at = ?,
              rate_limit_snapshot = COALESCE(?, rate_limit_snapshot)
        WHERE backend = ? AND thread_id = ? AND turn_id = ?
          AND (completed_at IS NULL OR completed_at_inferred = 1)`,
    ).run(
      params.completedAt,
      Date.now(),
      params.limitObservation ? JSON.stringify(params.limitObservation) : null,
      params.backend,
      params.threadId,
      params.turnId,
    );
    return result.changes > 0;
  }

  private persistCompletedAcpContext(completion: AcpUsageTurnCompletion): boolean {
    const { backend, threadId, turnId } = completion;
    const turn = this.stateDb.raw.prepare(
      `SELECT usage_turn_id, provider, model, final_context_tokens, acp_compaction_before_tokens
         FROM thread_usage_turns
        WHERE backend = ? AND thread_id = ? AND turn_id = ? AND parent_thread_id IS NULL
          AND EXISTS (
            SELECT 1 FROM thread_usage_lines AS line
             WHERE line.usage_turn_id = thread_usage_turns.usage_turn_id
               AND line.source = 'live' AND line.scope = 'turn'
               AND line.parent_thread_id IS NULL AND line.status != 'superseded'
          )`,
    ).get(backend, threadId, turnId) as {
      usage_turn_id: string;
      provider: string;
      model: string | null;
      final_context_tokens: number | null;
      acp_compaction_before_tokens: number | null;
    } | undefined;
    if (!turn) {
      // An unbilled prompt still supplied the first ordinary observation.
      // Without a billing model it can retire the candidate, but cannot verify it.
      if (completion.context) this.settlePendingAcpCompaction(completion, completion.context);
      return false;
    }
    const context = turn.final_context_tokens === null ? completion.context : undefined;
    const rememberCompaction = completion.compacted && turn.acp_compaction_before_tokens === null;
    if (!context && !rememberCompaction) return false;

    if (context) this.settlePendingAcpCompaction(completion, context, turn);
    const before = rememberCompaction
      ? completion.context?.finalContextTokens
        ?? turn.final_context_tokens
        ?? this.readAcpIdleCompactionBaseline(completion, turn)
      : null;
    this.stateDb.raw.prepare(
      `UPDATE thread_usage_turns
          SET final_context_tokens = COALESCE(?, final_context_tokens),
              peak_context_tokens = COALESCE(?, peak_context_tokens),
              model_context_window = COALESCE(?, model_context_window),
              acp_compaction_before_tokens = COALESCE(?, acp_compaction_before_tokens)
        WHERE usage_turn_id = ?`,
    ).run(context?.finalContextTokens ?? null, context?.peakContextTokens ?? null,
      context?.modelContextWindow ?? null, before, turn.usage_turn_id);
    return true;
  }

  private readAcpIdleCompactionBaseline(
    { backend, threadId, turnId, completedAt }: AcpUsageTurnCompletion,
    compactTurn: { provider: string; model: string | null },
  ): number {
    // A model switch invalidates the latest ordinary fill. Seeking farther
    // back to a matching model could use the fill from a different interval.
    const previous = this.stateDb.raw.prepare(
      `SELECT final_context_tokens, provider, model FROM thread_usage_turns
        WHERE backend = ? AND thread_id = ? AND parent_thread_id IS NULL
          AND backend GLOB 'acp:*'
          AND turn_id != ? AND completed_at <= ? AND final_context_tokens > 0
        ORDER BY completed_at DESC, observed_at DESC LIMIT 1`,
    ).get(backend, threadId, turnId, completedAt) as {
      final_context_tokens: number;
      provider: string;
      model: string | null;
    } | undefined;
    return previous && previous.model !== null
      && previous.model === compactTurn.model && previous.provider === compactTurn.provider
      ? previous.final_context_tokens
      : 0;
  }

  private settlePendingAcpCompaction(
    completion: AcpUsageTurnCompletion,
    context: NonNullable<AcpUsageTurnCompletion["context"]>,
    ordinaryTurn?: { provider: string; model: string | null },
  ): void {
    const { backend, threadId, turnId } = completion;
    const pending = this.stateDb.raw.prepare(
      `SELECT turn_id, completed_at, acp_compaction_before_tokens, provider, model FROM thread_usage_turns
        WHERE backend = ? AND thread_id = ? AND parent_thread_id IS NULL
          AND turn_id != ? AND completed_at <= ? AND acp_compaction_before_tokens > 0
        ORDER BY completed_at DESC, observed_at DESC LIMIT 1`,
    ).get(backend, threadId, turnId, context.firstObservedAt) as {
      turn_id: string;
      completed_at: number;
      acp_compaction_before_tokens: number;
      provider: string;
      model: string | null;
    } | undefined;
    if (!pending) return;
    if (ordinaryTurn && pending.model !== null
      && pending.provider === ordinaryTurn.provider && pending.model === ordinaryTurn.model
      && context.firstContextTokens < pending.acp_compaction_before_tokens) {
      this.insertThreadCompaction({
        backend, threadId, turnId: pending.turn_id,
        compactionId: JSON.stringify(["verified-acp", backend, threadId, pending.turn_id]),
        observedAt: pending.completed_at,
        updatedAt: context.firstObservedAt,
      });
    }
    // The first ordinary observation settles this interval. Keep zero as a
    // receipt so terminal re-emission cannot arm the same compaction again.
    this.stateDb.raw.prepare(
      `UPDATE thread_usage_turns SET acp_compaction_before_tokens = 0
        WHERE backend = ? AND thread_id = ? AND parent_thread_id IS NULL
          AND turn_id != ? AND completed_at <= ? AND acp_compaction_before_tokens > 0`,
    ).run(backend, threadId, turnId, context.firstObservedAt);
  }

  /**
   * Record one end time for turns their owner stopped, such as every turn
   * still running when the app shuts its agent processes down. That stop is
   * the observed end, so this replaces only a missing or inferred one.
   *
   * One transaction however many turns; none when no turn has a ledger row.
   */
  async completeThreadUsageTurns(params: {
    completedAt: number;
    turns: ReadonlyArray<{
      backend: ThreadOverlayState["backend"];
      threadId: string;
      turnId: string;
    }>;
  }): Promise<number> {
    const findOpen = this.stateDb.raw.prepare(
      `SELECT turn.usage_turn_id FROM thread_usage_turns AS turn
        WHERE turn.backend = ? AND turn.thread_id = ? AND turn.turn_id = ?
          AND (turn.completed_at IS NULL OR turn.completed_at_inferred = 1)
          AND EXISTS (
            SELECT 1 FROM thread_usage_lines AS line
             WHERE line.usage_turn_id = turn.usage_turn_id
               AND line.source = 'live'
               AND line.scope = 'turn'
               AND line.parent_thread_id IS NULL
               AND line.status != 'superseded'
          )`,
    );
    const usageTurnIds = params.turns.flatMap((turn) =>
      (findOpen.all(turn.backend, turn.threadId, turn.turnId) as Array<{
        usage_turn_id: string;
      }>).map((row) => row.usage_turn_id));
    if (usageTurnIds.length === 0) {
      return 0;
    }
    const complete = this.stateDb.raw.prepare(
      `UPDATE thread_usage_turns
          SET completed_at = ?, completed_at_inferred = NULL, updated_at = ?
        WHERE usage_turn_id = ?
          AND (completed_at IS NULL OR completed_at_inferred = 1)`,
    );
    const now = Date.now();
    return this.stateDb.raw.transaction(() => usageTurnIds.reduce(
      (changed, usageTurnId) =>
        changed + complete.run(params.completedAt, now, usageTurnId).changes,
      0,
    ))();
  }

  /**
   * Ledger turns whose recorded times may be wrong, for the one-time repair
   * in `repairThreadUsageTurnTimes`. Undefined once that repair has run.
   *
   * - A start that is not a plausible time (see `plausibleUsageTurnStartSpan`):
   *   Claude's UUIDv4 turn ids were read as UUIDv7.
   * - A start equal to the first observation, or none: every launch before
   *   provider-scope convergence stopped rewriting the ledger reset each start
   *   to its first usage write.
   * - An end that is missing or inferred: the same rewrite cleared ends, and
   *   the startup repair inferred some of them again.
   */
  async readThreadUsageTurnTimeRepairCandidates(params: { now?: number } = {}): Promise<Array<{
    backend: string;
    completedAt?: number;
    completedAtInferred: boolean;
    threadId: string;
    turnId?: string;
    usageTurnId: string;
  }> | undefined> {
    if (this.stateDb.getMeta(USAGE_TURN_TIME_REPAIR_META_KEY)) {
      return undefined;
    }
    const span = plausibleUsageTurnStartSpan(params.now ?? Date.now());
    const rows = this.stateDb.raw.prepare(
      `SELECT usage_turn_id, backend, thread_id, turn_id, completed_at, completed_at_inferred
         FROM thread_usage_turns
        WHERE started_at IS NULL
           OR started_at < ?
           OR started_at >= ?
           OR started_at = observed_at
           OR completed_at IS NULL
           OR completed_at_inferred = 1`,
    ).all(span.from, span.before) as Array<{
      backend: string;
      completed_at: number | null;
      completed_at_inferred: number | null;
      thread_id: string;
      turn_id: string | null;
      usage_turn_id: string;
    }>;
    return rows.map((row) => ({
      backend: row.backend,
      ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
      completedAtInferred: row.completed_at_inferred === 1,
      threadId: row.thread_id,
      ...(row.turn_id ? { turnId: row.turn_id } : {}),
      usageTurnId: row.usage_turn_id,
    }));
  }

  /**
   * Apply the one-time turn time repair and record that it ran. One
   * transaction.
   *
   * A recovered start replaces the stored one when it is plausible, no later
   * than the turn's first observation, and earlier than the stored start (or
   * the stored start is implausible). Any start still implausible afterwards
   * is cleared; readers then fall back to the first observation.
   * A recovered end replaces only a missing or inferred end, and never lands
   * before the start.
   */
  async repairThreadUsageTurnTimes(params: {
    now?: number;
    repairs: Array<{ completedAt?: number; startedAt?: number; usageTurnId: string }>;
  }): Promise<number> {
    const now = params.now ?? Date.now();
    const span = plausibleUsageTurnStartSpan(now);
    const repair = this.stateDb.raw.prepare(
      `UPDATE thread_usage_turns
          SET started_at = CASE
                WHEN @startedAt IS NOT NULL
                  AND @startedAt >= @from AND @startedAt < @before
                  AND @startedAt <= observed_at
                  AND (started_at IS NULL OR started_at < @from OR started_at >= @before
                    OR @startedAt < started_at)
                  THEN @startedAt
                ELSE started_at
              END,
              completed_at = CASE
                WHEN @completedAt IS NOT NULL
                  AND (completed_at IS NULL OR completed_at_inferred = 1)
                  AND @completedAt >= COALESCE(@startedAt, started_at, observed_at)
                  THEN @completedAt
                ELSE completed_at
              END,
              completed_at_inferred = CASE
                WHEN @completedAt IS NOT NULL
                  AND (completed_at IS NULL OR completed_at_inferred = 1)
                  AND @completedAt >= COALESCE(@startedAt, started_at, observed_at)
                  THEN NULL
                ELSE completed_at_inferred
              END,
              updated_at = @now
        WHERE usage_turn_id = @usageTurnId`,
    );
    const clearImplausible = this.stateDb.raw.prepare(
      `UPDATE thread_usage_turns
          SET started_at = NULL, updated_at = ?
        WHERE started_at < ? OR started_at >= ?`,
    );
    return this.stateDb.raw.transaction(() => {
      const changed = params.repairs.reduce((total, row) => total + repair.run({
        before: span.before,
        completedAt: row.completedAt ?? null,
        from: span.from,
        now,
        startedAt: row.startedAt ?? null,
        usageTurnId: row.usageTurnId,
      }).changes, 0);
      const cleared = clearImplausible.run(now, span.from, span.before).changes;
      this.stateDb.setMeta(USAGE_TURN_TIME_REPAIR_META_KEY, String(now));
      if (changed || cleared) this.pricingRepairGeneration++;
      return changed + cleared;
    })();
  }

  /**
   * Close ledger turns whose end was never observed: the process running them
   * quit or crashed, or its app-server died, before a terminal event arrived.
   * The caller picks `lastWriteBefore` so no live turn can qualify.
   *
   * The end is the turn's last dated usage write, which is when its spend was
   * last observed. It is capped at the next turn's start in the same thread,
   * since one thread runs one turn at a time. A migration or repricing stamps
   * `updated_at` on thousands of rows at once, so a stamp shared that widely
   * dates the rewrite, not the usage; those rows fall back to the first write.
   * Every repaired end is marked inferred, so an observed terminal replaces it.
   *
   * Idempotent, bounded to `limit` turns, and one transaction.
   */
  async repairUnfinishedThreadUsageTurns(params: {
    lastWriteBefore: number;
    limit: number;
  }): Promise<{ repaired: number; remaining: boolean; datedByFirstWrite: number }> {
    // A few distant candidates can span a long stretch of completed history.
    // Use at most four direct lookups per sparse thread to avoid sorting it.
    // For larger backlogs, seek the thread once and deduplicate starts before
    // LEAD so ties never count as the next start.
    const candidates = this.stateDb.raw.prepare(
      `WITH candidates AS MATERIALIZED (
         SELECT turn.usage_turn_id, turn.provider, turn.backend, turn.thread_id, turn.observed_at,
                COALESCE(turn.started_at, turn.observed_at) AS started_at,
                MIN(line.created_at) AS first_write_at,
                MAX(line.updated_at) AS last_write_at
           FROM thread_usage_turns AS turn
           JOIN thread_usage_lines AS line ON line.usage_turn_id = turn.usage_turn_id
          WHERE turn.completed_at IS NULL
            AND line.source = 'live'
            AND line.scope = 'turn'
            AND line.parent_thread_id IS NULL
            AND line.status != 'superseded'
          GROUP BY turn.usage_turn_id
         HAVING MAX(line.updated_at) < ?
          ORDER BY turn.observed_at, turn.usage_turn_id
          LIMIT ?
       ), candidate_threads AS MATERIALIZED (
         SELECT provider, backend, thread_id, MIN(started_at) AS first_start,
                MAX(MAX(started_at, first_write_at, last_write_at)) AS last_possible_end,
                COUNT(*) <= 4 AS sparse
           FROM candidates
          GROUP BY provider, backend, thread_id
       ), distinct_starts AS (
         SELECT DISTINCT thread.provider, thread.backend, thread.thread_id,
                COALESCE(next.started_at, next.observed_at) AS started_at
           FROM candidate_threads AS thread
          CROSS JOIN thread_usage_turns AS next INDEXED BY idx_thread_usage_turns_thread
             ON next.provider = thread.provider AND next.backend = thread.backend
            AND next.thread_id = thread.thread_id
          WHERE thread.sparse = 0
            AND COALESCE(next.started_at, next.observed_at) BETWEEN thread.first_start AND thread.last_possible_end
       ), next_starts AS (
         SELECT provider, backend, thread_id, started_at,
                LEAD(started_at) OVER (PARTITION BY provider, backend, thread_id ORDER BY started_at) AS next_started_at
           FROM distinct_starts
       )
       SELECT turn.usage_turn_id, turn.started_at, turn.first_write_at, turn.last_write_at,
              CASE WHEN thread.sparse THEN (
                SELECT MIN(COALESCE(next.started_at, next.observed_at))
                  FROM thread_usage_turns AS next INDEXED BY idx_thread_usage_turns_thread
                 WHERE next.provider = turn.provider AND next.backend = turn.backend
                   AND next.thread_id = turn.thread_id
                   AND COALESCE(next.started_at, next.observed_at) > turn.started_at
                   AND COALESCE(next.started_at, next.observed_at) <= MAX(turn.first_write_at, turn.last_write_at)
              ) ELSE next_starts.next_started_at END AS next_started_at
         FROM candidates AS turn
         JOIN candidate_threads AS thread USING (provider, backend, thread_id)
         LEFT JOIN next_starts USING (provider, backend, thread_id, started_at)
        ORDER BY turn.observed_at, turn.usage_turn_id`,
    ).all(params.lastWriteBefore, params.limit + 1) as Array<{
      usage_turn_id: string;
      started_at: number;
      first_write_at: number;
      last_write_at: number;
      next_started_at: number | null;
    }>;
    const repairs = candidates.slice(0, params.limit);
    if (repairs.length === 0) {
      return { repaired: 0, remaining: false, datedByFirstWrite: 0 };
    }
    const bulkRewrites = new Set((this.stateDb.raw.prepare(
      `SELECT updated_at FROM thread_usage_lines
        WHERE updated_at IN (SELECT value FROM json_each(?))
        GROUP BY updated_at
       HAVING COUNT(*) >= ?`,
    ).all(
      JSON.stringify([...new Set(repairs.map((row) => row.last_write_at))]),
      THREAD_USAGE_BULK_REWRITE_MIN_LINES,
    ) as Array<{ updated_at: number }>).map((row) => row.updated_at));
    const complete = this.stateDb.raw.prepare(
      `UPDATE thread_usage_turns
          SET completed_at = ?, completed_at_inferred = 1, updated_at = ?
        WHERE usage_turn_id = ? AND completed_at IS NULL`,
    );
    const now = Date.now();
    let datedByFirstWrite = 0;
    const repaired = this.stateDb.raw.transaction(() => repairs.reduce((changed, row) => {
      const rewritten = bulkRewrites.has(row.last_write_at);
      if (rewritten) datedByFirstWrite += 1;
      const lastUsageAt = rewritten ? row.first_write_at : row.last_write_at;
      const completedAt = Math.max(
        row.started_at,
        Math.min(lastUsageAt, row.next_started_at ?? lastUsageAt),
      );
      return changed + complete.run(completedAt, now, row.usage_turn_id).changes;
    }, 0))();
    if (repaired) this.pricingRepairGeneration++;
    return { repaired, remaining: candidates.length > params.limit, datedByFirstWrite };
  }

  async readUsageActivity(request: ReadUsageActivityRequest): Promise<{
    rows: UsageActivityRow[]; truncated: boolean; limitHistory: UsageLimitObservation[];
  }> {
    validateUsageActivityWindow(request);
    const db = this.stateDb.raw;
    // Table-scoped TEMP triggers track only the tables materializeUsageActivity
    // reads, so unrelated writes (overlays, meta, tool invocations, PR status)
    // do not bust the cache; data_version catches every other connection.
    // Never cache a transaction's snapshot or expose a cached object to callers.
    const dataVersion = db.pragma("data_version", { simple: true }) as number;
    const activityVersion = sqliteUsageActivityChangeVersion(db);
    const windowKey = `${request.from}:${request.to}:${request.includeTimeline === true}`;
    const cached = this.usageActivityCache;
    if (
      !db.inTransaction
      && activityVersion !== undefined
      && cached
      && cached.dataVersion === dataVersion
      && cached.activityVersion === activityVersion
    ) {
      const hit = cached.entries.get(windowKey);
      if (hit) {
        cached.entries.delete(windowKey);
        cached.entries.set(windowKey, hit);
        return structuredClone(hit);
      }
    }
    // The version checks and all dependent reads share one read snapshot.
    // A writer committing between the checks and BEGIN only invalidates the
    // cache early on the next read; it cannot leave stale data cached as current.
    const activity = db.transaction(() => this.materializeUsageActivity(request))();
    if (!db.inTransaction && activityVersion !== undefined) {
      const entries = cached && cached.dataVersion === dataVersion && cached.activityVersion === activityVersion
        ? cached.entries
        : new Map<string, { rows: UsageActivityRow[]; truncated: boolean; limitHistory: UsageLimitObservation[] }>();
      entries.delete(windowKey);
      entries.set(windowKey, activity);
      while (entries.size > 8) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      this.usageActivityCache = { dataVersion, activityVersion, entries };
    }
    return structuredClone(activity);
  }

  private materializeUsageActivity(request: ReadUsageActivityRequest): {
    rows: UsageActivityRow[]; truncated: boolean; limitHistory: UsageLimitObservation[];
  } {
    type ActivityRow = ThreadUsageLineRow & {
      activity_started_at: number | null; activity_completed_at: number | null;
      activity_rate_limit_snapshot: string | null;
      rollup_count?: number;
    };
    type CombinedActivityRow = ThreadUsageLineRow & {
      activity_started_at: number | null;
      activity_completed_at: number | null;
      activity_rate_limit_snapshot: string | null;
      row_updated_at: number;
      rollup_count: number | null;
      sum_input_tokens: number | null;
      sum_cached_input_tokens: number | null;
      sum_uncached_input_tokens: number | null;
      sum_cache_write_input_tokens: number | null;
      sum_output_tokens: number | null;
      sum_reasoning_output_tokens: number | null;
      sum_total_tokens: number | null;
      sum_cached_input_cost_micros: number | null;
      sum_uncached_input_cost_micros: number | null;
      sum_cache_write_input_cost_micros: number | null;
      sum_output_cost_micros: number | null;
      sum_total_cost_micros: number | null;
    };
    // Read PwrAgent's ledger once in a single scan, without parent-thread joins
    // that duplicate helper costs. Candidate timestamps are not used to
    // apportion turn cost.
    //
    // A monitor line is written already finalized and never gets a completion
    // time, so its write time is its completion. An open row whose last update
    // predates the window recorded no usage inside it: a turn whose completion
    // was never observed would otherwise match every later window.
    //
    // Background helpers (Token Miser, title generation, Factory decisions)
    // write monitor lines that are aggregated in SQLite from the same window
    // scan so they cannot spend the 5,000-row bound meant for turns and only
    // one representative ledger row per group crosses into JS.
    const combined = this.stateDb.raw.prepare(`
      WITH candidate_turn_ids(usage_turn_id, backend, thread_id) AS MATERIALIZED (
        SELECT usage_turn_id, backend, thread_id
        FROM thread_usage_turns INDEXED BY idx_thread_usage_turns_activity_completed
        WHERE completed_at IS NOT NULL AND completed_at >= @from
      ),
      candidate_line_rowids(line_rowid) AS MATERIALIZED (
        SELECT rowid
        FROM thread_usage_lines INDEXED BY idx_thread_usage_lines_activity_completed
        WHERE status != 'superseded'
          AND (completed_at IS NOT NULL OR (scope = 'monitor' AND status = 'finalized'))
          AND COALESCE(completed_at, created_at) >= @from
        UNION
        SELECT rowid
        FROM thread_usage_lines INDEXED BY idx_thread_usage_lines_activity_open
        WHERE status != 'superseded'
          AND completed_at IS NULL
          AND NOT (scope = 'monitor' AND status = 'finalized')
          AND updated_at >= @from
        UNION
        SELECT l.rowid
        FROM candidate_turn_ids ct
        CROSS JOIN thread_usage_lines l INDEXED BY idx_thread_usage_lines_completion_turn
          ON l.usage_turn_id = ct.usage_turn_id
        WHERE l.source = 'live' AND l.scope = 'turn' AND l.parent_thread_id IS NULL
          AND l.status != 'superseded' AND l.usage_turn_id IS NOT NULL
        UNION
        SELECT l.rowid
        FROM candidate_turn_ids ct
        CROSS JOIN thread_usage_lines l INDEXED BY idx_thread_usage_lines_gate_usage_turn
          ON l.backend = ct.backend AND l.thread_id = ct.thread_id AND l.usage_turn_id = ct.usage_turn_id
        WHERE l.status != 'superseded' AND l.usage_turn_id IS NOT NULL
      ),
      windowed AS MATERIALIZED (
        SELECT l.usage_line_id, l.backend, l.provider, l.thread_id, l.parent_thread_id,
          l.source, l.source_item_id, l.scope, l.status, l.model, l.price_status, l.currency,
          l.account_key, l.updated_at,
          l.input_tokens, l.cached_input_tokens, l.uncached_input_tokens, l.cache_write_input_tokens,
          l.output_tokens, l.reasoning_output_tokens, l.total_tokens,
          l.cached_input_cost_micros, l.uncached_input_cost_micros, l.cache_write_input_cost_micros,
          l.output_cost_micros, l.total_cost_micros,
          COALESCE(t.started_at, l.created_at) AS activity_started_at,
          COALESCE(t.completed_at, l.completed_at,
            CASE WHEN l.scope = 'monitor' AND l.status = 'finalized' THEN l.created_at END) AS activity_completed_at,
          t.rate_limit_snapshot AS activity_rate_limit_snapshot,
          (l.scope = 'monitor' AND l.status = 'finalized'
            AND COALESCE(l.source_item_id, '') LIKE 'system:%'
            AND COALESCE(t.started_at, l.created_at) >= @from
            AND COALESCE(t.completed_at, l.completed_at, l.created_at) < @to) AS is_helper
        FROM candidate_line_rowids c
        CROSS JOIN thread_usage_lines l ON l.rowid = c.line_rowid
        LEFT JOIN thread_usage_turns t ON t.usage_turn_id = l.usage_turn_id
        WHERE l.status != 'superseded'
          AND activity_started_at < @to
          AND CASE WHEN activity_completed_at IS NULL THEN l.updated_at >= @from
                   ELSE activity_completed_at >= @from END
      ),
      visible AS (
        SELECT w.usage_line_id AS row_id, w.activity_started_at, w.activity_completed_at,
          w.activity_rate_limit_snapshot, w.updated_at AS row_updated_at,
          NULL AS rollup_count,
          NULL AS sum_input_tokens, NULL AS sum_cached_input_tokens, NULL AS sum_uncached_input_tokens,
          NULL AS sum_cache_write_input_tokens, NULL AS sum_output_tokens, NULL AS sum_reasoning_output_tokens,
          NULL AS sum_total_tokens, NULL AS sum_cached_input_cost_micros, NULL AS sum_uncached_input_cost_micros,
          NULL AS sum_cache_write_input_cost_micros, NULL AS sum_output_cost_micros, NULL AS sum_total_cost_micros
        FROM windowed w
        WHERE w.is_helper = 0
        ORDER BY w.updated_at DESC, w.usage_line_id
        LIMIT 5001
      ),
      helpers AS (
        SELECT MIN(w.usage_line_id) AS row_id,
          MIN(w.activity_started_at) AS activity_started_at,
          MAX(w.activity_completed_at) AS activity_completed_at,
          NULL AS activity_rate_limit_snapshot,
          MAX(w.updated_at) AS row_updated_at,
          SUM(
            CASE
              WHEN w.source = 'openai_decisions'
                AND instr(w.source_item_id, ':batch:') > 0
                AND instr(substr(w.source_item_id, instr(w.source_item_id, ':batch:') + 7), ':') > 0
                AND substr(
                  substr(w.source_item_id, instr(w.source_item_id, ':batch:') + 7),
                  instr(substr(w.source_item_id, instr(w.source_item_id, ':batch:') + 7), ':') + 1
                ) GLOB '[1-9]*'
                AND substr(
                  substr(w.source_item_id, instr(w.source_item_id, ':batch:') + 7),
                  instr(substr(w.source_item_id, instr(w.source_item_id, ':batch:') + 7), ':') + 1
                ) NOT GLOB '*[^0-9]*'
              THEN CAST(
                substr(
                  substr(w.source_item_id, instr(w.source_item_id, ':batch:') + 7),
                  instr(substr(w.source_item_id, instr(w.source_item_id, ':batch:') + 7), ':') + 1
                ) AS INTEGER
              )
              ELSE 1
            END
          ) AS rollup_count,
          SUM(w.input_tokens) AS sum_input_tokens,
          SUM(w.cached_input_tokens) AS sum_cached_input_tokens,
          SUM(w.uncached_input_tokens) AS sum_uncached_input_tokens,
          SUM(w.cache_write_input_tokens) AS sum_cache_write_input_tokens,
          SUM(w.output_tokens) AS sum_output_tokens,
          SUM(w.reasoning_output_tokens) AS sum_reasoning_output_tokens,
          SUM(w.total_tokens) AS sum_total_tokens,
          SUM(w.cached_input_cost_micros) AS sum_cached_input_cost_micros,
          SUM(w.uncached_input_cost_micros) AS sum_uncached_input_cost_micros,
          SUM(w.cache_write_input_cost_micros) AS sum_cache_write_input_cost_micros,
          SUM(w.output_cost_micros) AS sum_output_cost_micros,
          SUM(w.total_cost_micros) AS sum_total_cost_micros
        FROM windowed w
        WHERE w.is_helper = 1
        GROUP BY w.backend, w.provider,
          COALESCE(NULLIF(CASE WHEN instr(substr(w.source_item_id, 8), ':') > 0
            THEN substr(w.source_item_id, 8, instr(substr(w.source_item_id, 8), ':') - 1)
            ELSE substr(w.source_item_id, 8) END, ''), 'helper'),
          COALESCE(w.parent_thread_id, w.thread_id), COALESCE(w.model, ''), w.price_status, w.currency,
          COALESCE(w.account_key, ''),
          CAST(w.activity_completed_at / @step AS INTEGER)
            - (w.activity_completed_at < 0 AND w.activity_completed_at % @step != 0)
      )
      SELECT l.*, r.activity_started_at, r.activity_completed_at, r.activity_rate_limit_snapshot,
        r.row_updated_at, r.rollup_count,
        r.sum_input_tokens, r.sum_cached_input_tokens, r.sum_uncached_input_tokens,
        r.sum_cache_write_input_tokens, r.sum_output_tokens, r.sum_reasoning_output_tokens,
        r.sum_total_tokens, r.sum_cached_input_cost_micros, r.sum_uncached_input_cost_micros,
        r.sum_cache_write_input_cost_micros, r.sum_output_cost_micros, r.sum_total_cost_micros
      FROM (
        SELECT 0 AS branch_order, * FROM visible
        UNION ALL
        SELECT 1 AS branch_order, * FROM helpers
      ) r
      JOIN thread_usage_lines l ON l.usage_line_id = r.row_id
      ORDER BY r.branch_order, CASE WHEN r.branch_order = 0 THEN -r.row_updated_at END, r.row_id
    `).all({ from: request.from, to: request.to, step: usageRollupStep(request.from, request.to) }) as CombinedActivityRow[];
    const rows: ActivityRow[] = [];
    const helperRows: ActivityRow[] = [];
    for (const row of combined) {
      if (row.rollup_count === null) {
        rows.push({ ...row, rollup_count: undefined });
      } else {
        helperRows.push({
          ...row,
          updated_at: row.row_updated_at,
          rollup_count: row.rollup_count,
          input_tokens: row.sum_input_tokens ?? row.input_tokens,
          cached_input_tokens: row.sum_cached_input_tokens ?? row.cached_input_tokens,
          uncached_input_tokens: row.sum_uncached_input_tokens ?? row.uncached_input_tokens,
          cache_write_input_tokens: row.sum_cache_write_input_tokens ?? row.cache_write_input_tokens,
          output_tokens: row.sum_output_tokens ?? row.output_tokens,
          reasoning_output_tokens: row.sum_reasoning_output_tokens ?? row.reasoning_output_tokens,
          total_tokens: row.sum_total_tokens ?? row.total_tokens,
          cached_input_cost_micros: row.sum_cached_input_cost_micros ?? row.cached_input_cost_micros,
          uncached_input_cost_micros: row.sum_uncached_input_cost_micros ?? row.uncached_input_cost_micros,
          cache_write_input_cost_micros: row.sum_cache_write_input_cost_micros ?? row.cache_write_input_cost_micros,
          output_cost_micros: row.sum_output_cost_micros ?? row.output_cost_micros,
          total_cost_micros: row.sum_total_cost_micros ?? row.total_cost_micros,
        });
      }
    }
    const visibleRows = rows.slice(0, 5000);
    const identityFor = (row: { backend: string; thread_id: string }) => buildLegacyEncodedThreadIdentityKey(
      row.backend as AppServerBackendKind, row.thread_id,
    );
    const rollups = rollUpBackgroundHelperRows(helperRows, request);
    // Resolve titles only after bounding the ledger result. The document's
    // primary key makes this one indexed lookup per distinct thread, rather
    // than a backend-wide scan repeated for every usage row.
    const identities = [...new Set([
      ...visibleRows.map(identityFor),
      ...rollups.map(({ line }) => identityFor({ backend: line.backend, thread_id: line.threadId })),
    ])];
    const titleRows = identities.length ? this.stateDb.raw.prepare(`
      SELECT identity_key, title FROM thread_search_documents
       WHERE identity_key IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify(identities)) as Array<{ identity_key: string; title: string }> : [];
    const titles = new Map(titleRows.map((row) => [row.identity_key, row.title]));
    const missingIdentities = identities.filter((identity) => !titles.has(identity));
    const historicalTitles = missingIdentities.length ? this.stateDb.raw.prepare(`
      SELECT identity_key, title FROM thread_usage_titles
       WHERE identity_key IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify(missingIdentities)) as Array<{ identity_key: string; title: string }> : [];
    for (const row of historicalTitles) titles.set(row.identity_key, row.title);
    const untitledThreadIds = [...new Set(visibleRows
      .filter((row) => !titles.has(identityFor(row)))
      .map((row) => row.thread_id))];
    // Headless automation execution threads are ephemeral and never join the
    // navigation index. Resolve only the bounded missing ids through the run
    // index, then use the owning Agent thread's last indexed title.
    const automationRuns = untitledThreadIds.length ? this.stateDb.raw.prepare(`
      SELECT r.backend, r.thread_id AS owner_thread_id,
             CASE WHEN json_valid(r.payload)
               THEN json_extract(r.payload, '$.backendThreadId') END AS execution_thread_id,
             a.name AS automation_name
        FROM automation_runs r
        JOIN automations a ON a.automation_id = r.automation_id
       WHERE CASE WHEN json_valid(r.payload)
         THEN json_extract(r.payload, '$.backendThreadId') END
         IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify(untitledThreadIds)) as Array<{
      backend: AppServerBackendKind;
      owner_thread_id: string;
      execution_thread_id: string;
      automation_name: string;
    }> : [];
    const ownerIdentities = [...new Set(automationRuns.map((run) =>
      buildLegacyEncodedThreadIdentityKey(run.backend, run.owner_thread_id)))];
    const ownerTitles = ownerIdentities.length ? this.stateDb.raw.prepare(`
      SELECT identity_key, title FROM thread_search_documents
       WHERE identity_key IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify(ownerIdentities)) as Array<{
      identity_key: string;
      title: string;
    }> : [];
    const ownerTitleByIdentity = new Map(ownerTitles.map((row) => [row.identity_key, row.title]));
    const missingOwnerIdentities = ownerIdentities.filter((identity) =>
      !ownerTitleByIdentity.has(identity));
    const historicalOwnerTitles = missingOwnerIdentities.length ? this.stateDb.raw.prepare(`
      SELECT identity_key, title FROM thread_usage_titles
       WHERE identity_key IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify(missingOwnerIdentities)) as Array<{
      identity_key: string;
      title: string;
    }> : [];
    for (const row of historicalOwnerTitles) {
      ownerTitleByIdentity.set(row.identity_key, row.title);
    }
    for (const run of automationRuns) {
      const executionIdentity = buildLegacyEncodedThreadIdentityKey(
        run.backend, run.execution_thread_id,
      );
      if (!titles.has(executionIdentity)) {
        titles.set(executionIdentity,
          ownerTitleByIdentity.get(buildLegacyEncodedThreadIdentityKey(
            run.backend, run.owner_thread_id,
          )) ?? run.automation_name);
      }
    }
    // Many ledger lines share one turn, and turns completing together often
    // share one reading, so relay each distinct reading once.
    const readings = new Map<string, UsageLimitObservation>();
    for (const row of visibleRows) {
      const stored = row.activity_rate_limit_snapshot;
      if (!stored || readings.has(stored)) continue;
      const reading = parseUsageLimitObservation(stored);
      if (reading) readings.set(stored, reading);
    }
    const step = usageRollupStep(request.from, request.to);
    const startOf = (row: ActivityRow) => row.activity_started_at ?? row.created_at;
    // A line inside one step and one side of each window edge needs no split.
    const checkpoints = readUsageCheckpoints(this.stateDb.raw, request.includeTimeline
      ? visibleRows.filter((row) => {
        const start = startOf(row);
        return Math.floor(start / step) !== Math.floor(row.updated_at / step)
          || (start < request.from && row.updated_at >= request.from)
          || (start < request.to && row.updated_at >= request.to);
      }).map((row) => row.usage_line_id)
      : []);
    const timelineOf = (row: ActivityRow) => {
      const all = checkpoints.get(row.usage_line_id);
      const kept = all && thinUsageCheckpoints(all, startOf(row), { from: request.from, to: request.to, step });
      return kept?.length ? { checkpoints: kept } : {};
    };
    return {
      limitHistory: [...readings.values()].sort((a, b) => a.observedAt - b.observedAt),
      truncated: rows.length > 5000,
      rows: [
        ...visibleRows.map((row) => ({
          ...timelineOf(row),
          line: { ...threadUsageLineFromRow(row),
            startedAt: startOf(row),
            completedAt: row.activity_completed_at ?? undefined },
          title: titles.get(identityFor(row)) || row.thread_id,
          updatedAt: row.updated_at,
          accountKey: row.account_key ?? readings.get(row.activity_rate_limit_snapshot ?? "")?.accountKey,
        })),
        ...rollups.map(({ line, rollup, updatedAt }) => ({
          line, rollup, updatedAt,
          accountKey: line.accountKey,
          title: titles.get(identityFor({ backend: line.backend, thread_id: line.threadId })) || line.threadId,
        })),
      ],
    };
  }

  /**
   * Model context only. Use the pricing ledger's two ordered indexes without
   * materializing pricing cards, repairing prices, or enriching turn metadata.
   * The stable createdAt sort in the former caller retained usage_line_id DESC
   * on ties; keep that order here, including child and self-parented lines.
   * Keep the ordering columns in the compound SELECT so SQLite can merge the
   * ordered branches instead of materializing and sorting an outer projection.
   */
  async readLatestThreadUsageModel(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
  }): Promise<Pick<ThreadUsageLineRecord, "model" | "provider" | "reasoningEffort" | "serviceTier"> | undefined> {
    const row = this.stateDb.raw.prepare(
      `SELECT model, provider, reasoning_effort, service_tier, created_at, usage_line_id
       FROM thread_usage_lines
       WHERE backend = ? AND thread_id = ?
         AND status != 'superseded' AND scope != 'monitor'
         AND model IS NOT NULL AND model != ''
       UNION ALL
       SELECT model, provider, reasoning_effort, service_tier, created_at, usage_line_id
       FROM thread_usage_lines
       WHERE backend = ? AND parent_thread_id = ? AND thread_id != ?
         AND status != 'superseded' AND scope != 'monitor'
         AND model IS NOT NULL AND model != ''
       ORDER BY created_at DESC, usage_line_id DESC
       LIMIT 1`,
    ).get(params.backend, params.threadId, params.backend, params.threadId, params.threadId) as {
      model: string;
      provider: string;
      reasoning_effort: string | null;
      service_tier: string | null;
    } | undefined;
    return row ? {
      model: row.model,
      provider: row.provider || "openai",
      reasoningEffort: row.reasoning_effort || undefined,
      ...(row.service_tier ? { serviceTier: row.service_tier } : {}),
    } : undefined;
  }

  /**
   * One thread's whole pricing ledger.
   *
   * Explicit transcript and Pricing reads can request the same baseline.
   * On a long thread each read materialized thousands of rows. A read is
   * reused until a row of this thread's ledger changes on this connection
   * (`sqliteUsageLedgerVersions`) or another connection commits. Callers
   * receive their own copy, because several of them decorate the lines.
   */
  async readThreadPricing(params: ThreadPricingReadParams): Promise<ThreadPricingLedgerRead> {
    return structuredClone(this.readStoredThreadPricing(params));
  }

  private readStoredThreadPricing(
    params: ThreadPricingReadParams,
    ownedSnapshot = false,
    onRepairNeeded?: () => void,
  ): ThreadPricingLedgerRead {
    const db = this.stateDb.raw;
    const ledgerVersions = sqliteUsageLedgerVersions(db);
    if (!ledgerVersions || (db.inTransaction && !ownedSnapshot)) {
      return this.withOmittedAntigravitySubAgentCount(
        params,
        this.materializeThreadPricing(params, { allowLazyReprice: !ownedSnapshot, onRepairNeeded }),
      );
    }
    const key = buildThreadIdentityKey(params.backend, params.threadId);
    const dataVersion = db.pragma("data_version", { simple: true }) as number;
    const ledgerVersion = ledgerVersions.get(params.threadId) ?? 0;
    const subAgentRevision = this.readAntigravitySubAgentRevision(params);
    const cached = this.threadPricingCache.get(key);
    this.threadPricingCache.delete(key);
    if (
      cached
      && cached.dataVersion === dataVersion
      && cached.ledgerVersion === ledgerVersion
    ) {
      if (cached.subAgentRevision === subAgentRevision) {
        this.threadPricingCache.set(key, cached);
        return cached.pricing;
      }
      // Only sub-agents changed: reuse materialized lines and recompute the
      // omitted Antigravity count without re-reading the ledger.
      const pricing = this.withOmittedAntigravitySubAgentCount(params, cached.basePricing);
      this.threadPricingCache.set(key, {
        ...cached,
        subAgentRevision,
        pricing,
      });
      return pricing;
    }
    let repairNeeded = false;
    const basePricing = this.materializeThreadPricing(params, {
      allowLazyReprice: !ownedSnapshot,
      onRepairNeeded: () => {
        repairNeeded = true;
        onRepairNeeded?.();
      },
    });
    const pricing = this.withOmittedAntigravitySubAgentCount(params, basePricing);
    if (!repairNeeded) {
      // Lazy repricing may have written; record the version after it.
      this.threadPricingCache.set(key, {
        dataVersion,
        ledgerVersion: ledgerVersions.get(params.threadId) ?? 0,
        subAgentRevision: this.readAntigravitySubAgentRevision(params),
        basePricing,
        pricing,
      });
      for (const staleKey of this.threadPricingCache.keys()) {
        if (this.threadPricingCache.size <= THREAD_PRICING_CACHE_THREADS) {
          break;
        }
        this.threadPricingCache.delete(staleKey);
      }
    }
    return pricing;
  }

  /** An open ledger projects committed rows and owner-local substitutions under one SQLite snapshot. */
  async readThreadPricingPage(params: {
    backend: AppServerBackendKind; threadId: string; offset: number; limit: number;
    gateSelection?: PricingGateSelection; deferGates?: boolean; overlay?: PricingPageOverlay;
  }) {
    const db = this.stateDb.raw;
    if (db.inTransaction) return undefined;
    const { backend, threadId } = params;
    const key = buildThreadIdentityKey(backend, threadId);
    let entry = this.openPricingPages.get(key);
    const currentDataVersion = db.pragma("data_version", { simple: true }) as number;
    const needsRepriceCheck = !entry?.index
      || entry.dirty.size > 0
      || entry.version !== currentDataVersion
      || entry.accountingOwner !== params.overlay?.accountingOwner
      || entry.decorationKey !== params.overlay?.decorationKey;
    if (
      needsRepriceCheck
      && !this.isThreadRepriceUnchanged(params)
      && this.firstUnpricedBatchHasModel(params)
    ) {
      await this.repriceThreadUsageHistory(params);
      entry = this.openPricingPages.get(key);
    }
    const storageKey = this.subAgentStorageKey(params);
    // Legacy totals may need a write, which cannot upgrade a stale WAL read snapshot.
    this.subAgentTable.initializeGateTotals(storageKey);
    if (!entry) {
      const page: OpenPricingPage = {
        version: -1, cards: new PricingPageCards(), dirtyCards: new Set(), localIds: new Set(),
        liveLines: new PricingPageLiveRows(), liveCards: new PricingPageLiveRows(),
        dirtyMarkers: new Set(), dirty: new Set(), stop: () => {},
      };
      const stopCards = watchPricingRows(db, "thread_sub_agents", storageKey, (id) => {
        if (!page.cards.needs(id)) page.dirtyCards.add(id);
        if (id.startsWith(ACP_NATIVE_SUBAGENT_MONITOR_ID_PREFIX)) page.omittedSubAgentCount = undefined;
      });
      const stopLedger = watchPricingPage(db, backend, threadId, (table, id) => {
        // A TEMP trigger also fires for rolled-back writes. Read the final values
        // under a committed snapshot before applying any of these hints.
        if (table === "thread_usage_lines") page.omittedSubAgentCount = undefined;
        if (table === "thread_compactions") {
          if (page.markers && id) page.dirtyMarkers.add(id);
          if (page.dirtyMarkers.size > 256) {
            page.markers = undefined;
            page.dirtyMarkers.clear();
          }
          return;
        }
        if (!page.index || !id) return;
        if (table === "thread_usage_lines") page.dirty.add(id);
        if (table === "thread_usage_turns") {
          for (const lineId of page.index.usageTurns.get(id) ?? []) page.dirty.add(lineId);
        }
        if (page.dirty.size > 256) {
          page.index = undefined;
          page.dirty.clear();
        }
      });
      page.stop = () => { stopCards(); stopLedger(); page.liveLines.close(); page.liveCards.close(); page.accounting?.close(); };
      entry = page;
    }
    const page = entry;
    this.openPricingPages.delete(key);
    this.openPricingPages.set(key, page);
    for (const [id, candidate] of this.openPricingPages) {
      if (this.openPricingPages.size <= THREAD_PRICING_CACHE_THREADS) break;
      candidate.stop();
      this.openPricingPages.delete(id);
    }
    try {
      if (page.accountingOwner !== params.overlay?.accountingOwner) {
        page.accounting?.close();
        page.accountingOwner = params.overlay?.accountingOwner;
        try {
          page.accounting = params.overlay?.openAccounting?.();
        } catch (error) {
          params.overlay?.accountingFailed?.(error);
          page.accounting = undefined;
          page.accountingOwner = undefined;
        }
        page.index = undefined;
      }
      let needsExternalReprice = false;
      const readSnapshot = db.transaction((allowRetry: boolean) => {
        const version = db.pragma("data_version", { simple: true }) as number;
        const overlay = params.overlay;
        page.liveLines.sync(overlay?.lines, page.dirty);
        page.liveCards.sync(overlay?.cards, page.dirtyCards);
        if (version !== page.version || page.decorationKey !== overlay?.decorationKey) {
          page.index = undefined;
          page.markers = undefined;
          page.dirtyMarkers.clear();
          if (version !== page.version) page.omittedSubAgentCount = undefined;
          page.version = version;
          page.decorationKey = overlay?.decorationKey;
        }
        const decorate = (line: ThreadUsageLineRecord) => {
          if (overlay?.isLocal(line)) page.localIds.add(line.usageLineId);
          return overlay?.decorate(line) ?? line;
        };
        const readCards = (ids: string[]) => this.subAgentTable.getMany(storageKey, ids);
        const needCards = (lines: Iterable<ThreadUsageLineRecord>) => {
          for (const line of lines) {
            if (line.scope === "monitor" && line.sourceItemId && page.cards.needs(line.sourceItemId)) page.dirtyCards.add(line.sourceItemId);
          }
        };
        if (page.index) {
          const readChanged = (ids: Iterable<string>) => {
            const rows: ThreadUsageLineRecord[] = [];
            const live = new Map<string, ThreadUsageLineRecord>();
            const missing = new Set<string>();
            for (const id of ids) {
              page.localIds.delete(id);
              const replacement = overlay?.lines?.get(id);
              if (replacement) live.set(id, replacement);
              const line = this.readThreadUsageLineSync(id);
              if (line && line.status !== "superseded" && line.backend === backend
                && (line.threadId === threadId || line.parentThreadId === threadId)) rows.push(line);
              else missing.add(id);
            }
            this.attachUsageTurnMetadataSync(backend, threadId, rows);
            if (page.accounting && page.prices) {
              for (const line of rows) page.prices.replace(line.usageLineId, line, page.accounting);
              for (const id of missing) page.prices.replace(id, undefined, page.accounting);
            }
            return [...rows.filter((line) => !live.has(line.usageLineId)), ...live.values()].map(decorate);
          };
          const retiredMonitors = new Set<string>();
          const changed = new Map(readChanged(page.dirty).map((line) => [line.usageLineId, line]));
          for (const id of page.dirty) {
            if (page.index.sameLine(id, changed.get(id))) {
              page.dirty.delete(id);
              changed.delete(id);
            } else {
              const old = page.index.get(id);
              const next = changed.get(id);
              if (old?.scope === "monitor" && old.sourceItemId && (next?.scope !== "monitor" || old.sourceItemId !== next.sourceItemId)) retiredMonitors.add(old.sourceItemId);
              // Stored prices win in the savings equation. Only a live-only
              // gate can change that equation independently of the stored index.
              for (const line of [old, next]) {
                if (line?.scope === "monitor" && line.sourceItemId && !page.prices?.gate(line.sourceItemId)) page.accounting?.changed(line);
              }
              if (page.index.replaceMonitor(id, next)) {
                page.dirty.delete(id);
                changed.delete(id);
              }
            }
          }
          if (!page.index.rewindChanged(page.dirty, changed)) page.index = undefined;
          if (page.index) {
            needCards(changed.values());
            if (!page.cards.update(page.dirtyCards, readCards, overlay?.cards, page.index)
              || !page.index.append([...changed.values()])) page.index = undefined;
            if (page.index) {
              for (const id of retiredMonitors) page.dirtyCards.add(id);
              page.cards.forgetUnused(page.dirtyCards, page.index, overlay?.cards);
            }
          }
        }
        if (!page.index) {
          page.cards = new PricingPageCards();
          page.dirtyCards.clear();
          page.localIds.clear();
          const baseline = this.readStoredThreadPricing(params, true, () => {
            needsExternalReprice = true;
          });
          if (needsExternalReprice && allowRetry) {
            return undefined;
          }
          if (page.accounting) {
            page.accounting.reset();
            page.prices = new PricingPagePrices(threadId);
            for (const line of baseline.lines) page.prices.replace(line.usageLineId, line, page.accounting);
          }
          const lines = new Map(baseline.lines.map((line) => [line.usageLineId, line]));
          for (const [id, line] of overlay?.lines ?? []) lines.set(id, line);
          needCards(lines.values());
          for (const id of overlay?.cards?.keys() ?? []) page.dirtyCards.add(id);
          page.cards.update(page.dirtyCards, readCards, overlay?.cards);
          page.index = ThreadPricingPageIndex.fromHistory(Array.from(lines.values(), decorate), page.cards.effective);
          if (!page.index) return undefined;
        }
        page.dirty.clear();
        page.dirtyCards.clear();
        type MarkerRow = ThreadCompactionRow & { rowid: number };
        if (!page.markers) {
          page.markers = new PricingPageMarkers();
          const rows = prepareSqliteRead(db, `SELECT rowid, * FROM thread_compactions WHERE backend = ? AND thread_id = ?`)
            .all(backend, threadId) as MarkerRow[];
          for (const row of rows) page.markers.set(row.compaction_id, { marker: readThreadCompactionRow(row), rowid: row.rowid });
        } else {
          for (const id of page.dirtyMarkers) {
            const row = prepareSqliteRead(db, `SELECT rowid, * FROM thread_compactions WHERE compaction_id = ? AND backend = ? AND thread_id = ?`)
              .get(id, backend, threadId) as MarkerRow | undefined;
            page.markers.set(id, row && { marker: readThreadCompactionRow(row), rowid: row.rowid });
          }
        }
        page.dirtyMarkers.clear();
        if (page.omittedSubAgentCount === undefined) {
          page.omittedSubAgentCount = this.readOmittedAntigravitySubAgentCount(params);
        }
        const omittedSubAgentCount = this.reconcileLiveOmittedAntigravitySubAgentCount({
          backend,
          threadId,
          storageKey,
          committedOmittedCount: page.omittedSubAgentCount,
          liveLines: overlay?.lines,
        });
        const history = page.index.page({
          ...params, merged: Boolean(overlay?.lines?.size || page.localIds.size),
          markerRevision: page.markers.revision() + page.cards.revision(), summaries: this.readStoredPricingSummaries(params),
          omittedSubAgentCount,
          markers: (lineIds, turns) => page.markers!.read(lineIds, turns),
        });
        const tokenMiserGateTotals = addTokenMiserGateAccountingTotals(this.subAgentTable.gateTotals(storageKey), page.cards.adjustment);
        if (page.accounting && page.prices) {
          const prices = page.prices;
          try {
            page.accounting.project(history, tokenMiserGateTotals, {
              gate: (id) => prices.gate(id) ?? overlay?.liveGate?.(id), parent: prices.parent, auxiliaryHelperCost: prices.auxiliaryHelperCost,
              invocations: () => (prepareSqliteRead(db, `SELECT * FROM thread_tool_invocations WHERE backend = ? AND thread_id = ?
                ORDER BY observed_at DESC, invocation_id DESC LIMIT 200`).all(backend, threadId) as ThreadToolInvocationRow[]).map(threadToolInvocationFromRow),
            }, params.deferGates);
          } catch (error) {
            // Retry optional accounting through the ordinary reader, which can
            // still serve ledger prices if the metadata store is unavailable.
            overlay?.accountingFailed?.(error);
            page.stop();
            this.openPricingPages.delete(key);
            return undefined;
          }
        }
        return { ...history, tokenMiserGateTotals };
      });
      let result = readSnapshot(true);
      if (needsExternalReprice) {
        await this.repriceThreadUsageHistory(params);
        if (this.openPricingPages.get(key) !== page) return undefined;
        needsExternalReprice = false;
        result = readSnapshot(false);
      }
      return result;
    } catch (error) {
      page.stop();
      this.openPricingPages.delete(key);
      this.threadPricingCache.delete(key);
      throw error;
    }
  }

  /** The alert total includes priced historical gaps and in-flight monitor usage. */
  readThreadSpendMicros(params: ThreadSpendRead & { thresholdMicros?: undefined }): Promise<number>;
  readThreadSpendMicros(params: ThreadSpendRead & { thresholdMicros: number }): Promise<number | null>;
  async readThreadSpendMicros(params: ThreadSpendRead & { thresholdMicros?: number }): Promise<number | null> {
    const db = this.stateDb.raw;
    // The summary and the indexed checks for exceptions share one SQLite snapshot.
    const readSummary = () => prepareSqliteRead(db, THREAD_SPEND_SUMMARY).get({ backend: params.backend, threadId: params.threadId }) as {
      micros: number | null; unpriced: number | null; ready: number | null;
      direct_ceiling: number | null; parent_ceiling: number | null; direct_replacement: number | null; parent_replacement: number | null;
    };
    let summary = readSummary();
    if (
      summary.unpriced
      && !this.isThreadRepriceUnchanged(params)
      && this.firstUnpricedBatchHasModel(params)
    ) {
      // A better-sqlite3 transaction callback cannot await. Complete the repair
      // and total on its snapshot before returning the promise to the caller.
      const pending = this.repriceThreadUsageHistory(params);
      if (pending) await pending;
      summary = readSummary();
    }
    if (!params.localModelIds.length && !params.liveLines.length) {
      const ceiling = Math.max(summary.direct_ceiling ?? 0, summary.parent_ceiling ?? 0,
        summary.direct_replacement ?? 0, summary.parent_replacement ?? 0);
      const stored = summary.micros ?? 0;
      if (!ceiling && !params.liveGates?.size) return stored;
      const live = params.liveGates?.size ? params.liveGates.positiveUsdMicros : 0;
      // Replacing a stored nonnegative charge can only lower this gross sum.
      // A possible crossing still needs the exact historical gaps and overlays.
      const safeReplacements = !params.liveGates?.size || (summary.direct_replacement === null && summary.parent_replacement === null);
      if (safeReplacements && summary.ready === 1 && live !== undefined && params.thresholdMicros !== undefined
        && stored + live + ceiling * gapMicrosPerComponentToken < params.thresholdMicros) return null;
    }
    // Never retain uncommitted caller state. Our own read transaction keeps
    // the spend checkpoint, changed rows, worker replacements and summary on
    // the same snapshot when another owner is writing this profile.
    const retain = !db.inTransaction;
    const key = buildThreadIdentityKey(params.backend, params.threadId);
    if (retain) sqliteUsageLedgerVersions(db);
    try {
      return db.transaction(() => projectedThreadSpend({
        ...params,
        db,
        key,
        retain,
        readSummaryMicros: () => readSummary().micros ?? 0,
        readBaseline: () => this.readStoredThreadPricing(params, retain).lines,
        readChanged: (ids) => {
          const lines: ThreadUsageLineRecord[] = [];
          for (const id of ids) {
            const line = this.readThreadUsageLineSync(id);
            if (line && line.backend === params.backend && line.status !== "superseded"
              && (line.threadId === params.threadId || line.parentThreadId === params.threadId)) lines.push(line);
          }
          this.attachUsageTurnMetadataSync(params.backend, params.threadId, lines);
          return lines;
        },
      }))();
    } catch (error) {
      if (retain) {
        this.threadPricingCache.delete(key);
        forgetThreadSpend(db, key);
      }
      throw error;
    }
  }

  /** A model-less retry batch cannot repair a price, apart from a free fork baseline. */
  private firstUnpricedBatchHasModel(params: { backend: ThreadOverlayState["backend"]; threadId: string }): boolean {
    return Boolean(prepareSqliteRead(this.stateDb.raw, `
      SELECT 1 FROM (
        SELECT model, scope, created_at, usage_line_id
          FROM thread_usage_lines INDEXED BY idx_thread_usage_lines_unpriced_thread
         WHERE backend = @backend AND thread_id = @threadId AND status != 'superseded' AND price_status != 'priced'
         UNION ALL
        SELECT model, scope, created_at, usage_line_id
          FROM thread_usage_lines INDEXED BY idx_thread_usage_lines_unpriced_parent
         WHERE backend = @backend AND parent_thread_id = @threadId AND thread_id != @threadId
           AND status != 'superseded' AND price_status != 'priced'
         ORDER BY created_at DESC, usage_line_id DESC LIMIT @batch
      ) WHERE model IS NOT NULL OR scope = 'fork-baseline' LIMIT 1
    `).get({ backend: params.backend, threadId: params.threadId, batch: THREAD_PRICING_LAZY_REPRICE_BATCH_SIZE }));
  }

  /** Transcript usage candidates for the requested turn IDs in ledger order. */
  async readThreadTurnUsageLines(params: ThreadPricingReadParams & {
    turnIds: readonly string[];
  }): Promise<ThreadUsageLineRecord[]> {
    if (params.turnIds.length === 0) return [];
    const statement = this.stateDb.raw.prepare(
      `SELECT * FROM thread_usage_lines INDEXED BY idx_thread_usage_lines_turn
       WHERE backend = @backend AND thread_id = @threadId
         AND status != 'superseded' AND scope = 'turn'
         AND turn_id IN (SELECT value FROM json_each(@turnIds))
       UNION ALL
       SELECT * FROM thread_usage_lines INDEXED BY idx_thread_usage_lines_child_turn
       WHERE backend = @backend AND parent_thread_id = @threadId AND thread_id != @threadId
         AND status != 'superseded' AND scope = 'turn'
         AND turn_id IN (SELECT value FROM json_each(@turnIds))
       ORDER BY created_at DESC, usage_line_id DESC`,
    );
    const keys = { ...params, turnIds: JSON.stringify(params.turnIds) };
    const read = () => {
      const lines = (statement.all(keys) as ThreadUsageLineRow[]).map(threadUsageLineFromRow);
      this.attachUsageTurnMetadataSync(params.backend, params.threadId, lines);
      return lines;
    };
    const lines = read();
    const canRepair = (line: ThreadUsageLineRecord) => line.turnUsageAttributed !== false
      && line.priceStatus !== "priced" && repriceTokenUsageLine(line).priceStatus === "priced";
    if (lines.some(canRepair)) {
      // The retry barrier includes newer ledger rows. Stop once the
      // requested prices settle and let Pricing repair the older tail.
      await this.repriceThreadUsageHistory(params, () =>
        new Set(read().filter(canRepair).map((line) => line.usageLineId)));
      return read();
    }
    return lines;
  }

  /** Latest non-superseded turn cumulative state for cold restart hydration. */
  async readThreadLatestCumulativeUsage(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<{
    turnId: string;
    inputTokens: number;
    cachedInputTokens: number;
    uncachedInputTokens: number;
    outputTokens: number;
    reasoningOutputTokens: number;
    totalTokens: number;
    priorHighWaterTotal?: number;
  } | undefined> {
    const rows = prepareSqliteRead(
      this.stateDb.raw,
      `SELECT rowid,
              created_at,
              turn_id,
              cumulative_input_tokens,
              cumulative_cached_input_tokens,
              cumulative_uncached_input_tokens,
              cumulative_output_tokens,
              cumulative_reasoning_output_tokens,
              cumulative_total_tokens
         FROM thread_usage_lines INDEXED BY idx_thread_usage_lines_read_thread
        WHERE backend = @backend
          AND thread_id = @threadId
          AND status != 'superseded'
          AND (
            (scope = 'turn' AND parent_thread_id IS NULL)
            OR (scope = 'monitor' AND parent_thread_id = @threadId)
          )
          AND turn_id IS NOT NULL
          AND cumulative_total_tokens IS NOT NULL
          AND cumulative_input_tokens IS NOT NULL
        ORDER BY created_at DESC, usage_line_id DESC
        LIMIT 8`,
    ).all(params) as Array<{
      rowid: number;
      created_at: number;
      turn_id: string;
      cumulative_input_tokens: number;
      cumulative_cached_input_tokens: number | null;
      cumulative_uncached_input_tokens: number | null;
      cumulative_output_tokens: number | null;
      cumulative_reasoning_output_tokens: number | null;
      cumulative_total_tokens: number;
    }>;
    // Pick the most recent turn chronologically (created_at DESC, rowid DESC)
    // rather than MAX(cumulative_total_tokens), so a post-reset turn does not
    // hydrate an older, larger pre-reset watermark. Also surface any higher
    // pre-reset cumulative total from earlier rows so post-restart stale
    // pre-reset snapshot rejection retains the pre-reset baseline.
    let best: (typeof rows)[number] | undefined;
    let maxTotal = 0;
    for (const row of rows) {
      if (row.cumulative_total_tokens > maxTotal) {
        maxTotal = row.cumulative_total_tokens;
      }
      if (
        !best
        || row.created_at > best.created_at
        || (row.created_at === best.created_at && row.rowid > best.rowid)
      ) {
        best = row;
      }
    }
    if (!best) return undefined;
    const cachedInputTokens = best.cumulative_cached_input_tokens ?? 0;
    const inputTokens = best.cumulative_input_tokens;
    return {
      turnId: best.turn_id,
      inputTokens,
      cachedInputTokens,
      uncachedInputTokens: best.cumulative_uncached_input_tokens
        ?? Math.max(0, inputTokens - cachedInputTokens),
      outputTokens: best.cumulative_output_tokens ?? 0,
      reasoningOutputTokens: best.cumulative_reasoning_output_tokens ?? 0,
      totalTokens: best.cumulative_total_tokens,
      ...(maxTotal > best.cumulative_total_tokens ? { priorHighWaterTotal: maxTotal } : {}),
    };
  }

  /** Transcript anchors need only the parent turns' persisted timestamps. */
  async readThreadTurnTimings(params: {
    backend: AppServerBackendKind;
    threadId: string;
    turnIds: readonly string[];
  }): Promise<AppServerThreadTurnMetadata[]> {
    if (!params.turnIds.length) return [];
    const rows = prepareSqliteRead(this.stateDb.raw,
      `SELECT line.turn_id AS id, turn.started_at AS startedAt, turn.completed_at AS completedAt
        FROM thread_usage_lines AS line INDEXED BY idx_thread_usage_lines_turn
        JOIN thread_usage_turns AS turn ON turn.usage_turn_id = line.usage_turn_id
        WHERE line.backend = @backend AND line.thread_id = @threadId
          AND line.scope = 'turn' AND line.status != 'superseded'
          AND line.turn_id IN (SELECT value FROM json_each(@turnIds))
          AND turn.backend = line.backend AND turn.thread_id = line.thread_id
        ORDER BY line.created_at DESC, line.usage_line_id DESC`,
    ).all({ ...params, turnIds: JSON.stringify(params.turnIds) }) as Array<{
      id: string; startedAt: number | null; completedAt: number | null;
    }>;
    return rows.map(({ id, startedAt, completedAt }) =>
      ({ id, startedAt: startedAt ?? undefined, completedAt: completedAt ?? undefined }));
  }

  private materializeThreadPricing(
    params: ThreadPricingReadParams,
    options?: { allowLazyReprice?: boolean; onRepairNeeded?: () => void },
  ): ThreadPricingLedgerRead {
    const lineRows = this.stateDb.raw
      .prepare(
        `SELECT *
         FROM (
           SELECT *
           FROM thread_usage_lines
           WHERE backend = ?
             AND status != 'superseded'
             AND thread_id = ?
           UNION ALL
           SELECT *
           FROM thread_usage_lines
           WHERE backend = ?
             AND status != 'superseded'
             AND parent_thread_id = ?
             AND thread_id != ?
         )
         ORDER BY created_at DESC, usage_line_id DESC`,
      )
      .all(
        params.backend,
        params.threadId,
        params.backend,
        params.threadId,
        params.threadId,
      ) as ThreadUsageLineRow[];

    // Pricing catalogs and pricing rules can change without touching sqlite's
    // schema, and an unpriced row can sit behind newer priced rows. When any
    // displayed card is unpriced, lazily retry those rows in ten-row groups,
    // newest first. A group with no repairs stops the scan, so permanently
    // unknown histories cost one bounded read rather than a full-ledger walk
    // on every load.
    const unpricedRows = lineRows.filter(
      (row) => row.price_status !== "priced",
    );
    if (unpricedRows.length > 0) {
      const candidates = unpricedRows.map((row) => ({
        existing: row,
        line: threadUsageLineFromRow(row),
      }));
      // The context-window ceiling lives on the turn record, not the line row.
      this.attachUsageTurnMetadataSync(
        params.backend,
        params.threadId,
        candidates.map((candidate) => candidate.line),
      );
      const repairs: Array<{
        existing: ThreadUsageLineRow;
        repaired: ThreadUsageLineRecord;
      }> = [];
      for (
        let offset = 0;
        offset < candidates.length;
        offset += THREAD_PRICING_LAZY_REPRICE_BATCH_SIZE
      ) {
        const batch = candidates.slice(
          offset,
          offset + THREAD_PRICING_LAZY_REPRICE_BATCH_SIZE,
        );
        let repairedInBatch = 0;
        for (const candidate of batch) {
          const repaired = repriceTokenUsageLine(candidate.line);
          if (repaired.priceStatus !== "priced") {
            continue;
          }
          repairs.push({ existing: candidate.existing, repaired });
          repairedInBatch += 1;
        }
        if (repairedInBatch === 0) {
          break;
        }
      }

      if (repairs.length > 0) {
        if (options?.allowLazyReprice === false) {
          options.onRepairNeeded?.();
        } else {
          this.persistThreadUsagePricingRepairsSync(repairs, params.onRepriced);
          return this.materializeThreadPricing(params, options);
        }
      }
    }

    const lines = lineRows.map(threadUsageLineFromRow);
    this.attachUsageTurnMetadataSync(params.backend, params.threadId, lines);

    return {
      lines,
      summaries: this.readStoredPricingSummaries(params),
    };
  }

  private readStoredPricingSummaries(params: { backend: AppServerBackendKind; threadId: string }): ThreadPricingSummary[] {
    // Seek by thread and sort just its groups. The provider-first primary key
    // can walk unrelated summaries to satisfy this ordering.
    const summaryRows = this.stateDb.raw
      .prepare(
        `SELECT * FROM thread_pricing_summaries INDEXED BY idx_thread_pricing_summaries_thread
         WHERE backend = ? AND thread_id = ?
         ORDER BY provider ASC, currency ASC`,
      )
      .all(params.backend, params.threadId) as ThreadPricingSummaryRow[];
    return summaryRows.map(threadPricingSummaryFromRow);
  }

  /**
   * Stored running totals and a reference-price provenance flag. No usage
   * rows are materialized and no repricing repair runs on this read.
   * Pin the sparse index for each family membership check. ANALYZE can favor
   * an index containing all metered lines when reference prices are clustered.
   * Keep the catalog predicate literal to match the partial indexes.
   */
  async readThreadPricingSummaries(threads: ReadonlyArray<{
    backend: ThreadOverlayState["backend"];
    threadId: string;
  }>): Promise<ThreadPricingSummary[]> {
    const statement = this.stateDb.raw.prepare(
      `SELECT summary.*, EXISTS (
         SELECT 1 FROM thread_usage_lines AS line INDEXED BY idx_thread_usage_lines_assumed_thread
         WHERE line.backend = summary.backend
           AND line.thread_id = summary.thread_id
           AND line.provider = summary.provider AND line.currency = summary.currency
           AND line.status != 'superseded' AND line.price_status = 'priced'
           AND line.pricing_catalog_id = 'openrouter-assumed'
         UNION ALL
         SELECT 1 FROM thread_usage_lines AS line INDEXED BY idx_thread_usage_lines_assumed_parent
         WHERE line.backend = summary.backend
           AND line.parent_thread_id = summary.thread_id
           AND line.provider = summary.provider AND line.currency = summary.currency
           AND line.status != 'superseded' AND line.price_status = 'priced'
           AND line.pricing_catalog_id = 'openrouter-assumed'
       ) AS has_assumed_pricing
       FROM thread_pricing_summaries AS summary INDEXED BY idx_thread_pricing_summaries_thread
       WHERE summary.backend = ? AND summary.thread_id = ?
       ORDER BY provider ASC, currency ASC`,
    );
    return threads.flatMap((thread) => {
      const omittedSubAgentCount = this.readOmittedAntigravitySubAgentCount(thread);
      const rows = (statement.all(thread.backend, thread.threadId) as Array<ThreadPricingSummaryRow & { has_assumed_pricing: number }>)
        .map((row) => ({
          ...threadPricingSummaryFromRow(row),
          ...(row.has_assumed_pricing ? { hasAssumedPricing: true as const } : {}),
          ...(omittedSubAgentCount > 0 ? { omittedSubAgentCount } : {}),
        }));
      if (rows.length > 0 || omittedSubAgentCount <= 0) {
        return rows;
      }
      return [{
        backend: thread.backend,
        cachedInputTokens: 0,
        currency: "USD",
        inputTokens: 0,
        omittedSubAgentCount,
        outputTokens: 0,
        pricedUsageLineCount: 0,
        provider: "google",
        reasoningOutputTokens: 0,
        threadId: thread.threadId,
        totalCostMicros: 0,
        totalTokens: 0,
        uncachedInputTokens: 0,
        unpricedUsageLineCount: 0,
        updatedAt: 0,
        usageLineCount: 0,
      }];
    });
  }

  private readAntigravitySubAgentRevision(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
  }): number {
    if (params.backend !== "acp:antigravity") {
      return 0;
    }
    const storageKey = encodeThreadIdentityKeyForStorage(
      buildThreadIdentityKey(params.backend, params.threadId),
    );
    const row = prepareSqliteRead(
      this.stateDb.raw,
      "SELECT revision FROM thread_sub_agent_revisions WHERE thread_id = ?",
    ).get(storageKey) as { revision: number } | undefined;
    return row?.revision ?? 0;
  }

  /**
   * Antigravity ACP omits `invoke_subagent` worker token usage upstream. Count
   * recorded native Antigravity sub-agent cards that have no matching usage
   * line so every pricing surface can mark the thread's total as parent-only.
   * Pure indexed read: zero writes and O(log N) seek on non-Antigravity no-op.
   */
  private readOmittedAntigravitySubAgentCount(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
  }): number {
    if (params.backend !== "acp:antigravity") {
      return 0;
    }
    const storageKey = encodeThreadIdentityKeyForStorage(
      buildThreadIdentityKey(params.backend, params.threadId),
    );
    const row = prepareSqliteRead(
      this.stateDb.raw,
      `SELECT count(*) AS count
       FROM thread_sub_agents AS sub
       WHERE sub.thread_id = ?
         AND sub.monitor_id >= 'acp-native:'
         AND sub.monitor_id < 'acp-native;'
         AND NOT EXISTS (
           SELECT 1 FROM thread_usage_lines AS line INDEXED BY idx_thread_usage_lines_source
           WHERE line.backend = ?
             AND line.thread_id = ?
             AND line.source_item_id = sub.monitor_id
             AND line.source_item_id IS NOT NULL
             AND line.status != 'superseded'
         )
         AND NOT EXISTS (
           SELECT 1 FROM thread_usage_lines AS line INDEXED BY idx_thread_usage_lines_gate_child_source
           WHERE line.backend = ?
             AND line.parent_thread_id = ?
             AND line.parent_thread_id IS NOT NULL
             AND line.source_item_id = sub.monitor_id
             AND line.source_item_id IS NOT NULL
             AND line.status != 'superseded'
         )`,
    ).get(
      storageKey,
      params.backend,
      params.threadId,
      params.backend,
      params.threadId,
    ) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  private reconcileLiveOmittedAntigravitySubAgentCount(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    storageKey: string;
    committedOmittedCount: number;
    liveLines?: ReadonlyMap<string, ThreadUsageLineRecord>;
  }): number {
    if (params.backend !== "acp:antigravity" || !params.liveLines?.size) {
      return params.committedOmittedCount;
    }
    const touchedNativeIds = new Set<string>();
    for (const line of params.liveLines.values()) {
      if (line.sourceItemId?.startsWith(ACP_NATIVE_SUBAGENT_MONITOR_ID_PREFIX)) {
        touchedNativeIds.add(line.sourceItemId);
      }
    }
    if (touchedNativeIds.size === 0) {
      return params.committedOmittedCount;
    }
    const hasSubAgent = prepareSqliteRead(
      this.stateDb.raw,
      "SELECT 1 FROM thread_sub_agents WHERE thread_id = ? AND monitor_id = ?",
    );
    const readCommittedCoverage = prepareSqliteRead(
      this.stateDb.raw,
      `SELECT usage_line_id FROM thread_usage_lines INDEXED BY idx_thread_usage_lines_source
       WHERE backend = ? AND thread_id = ? AND source_item_id = ? AND source_item_id IS NOT NULL AND status != 'superseded'
       UNION ALL
       SELECT usage_line_id FROM thread_usage_lines INDEXED BY idx_thread_usage_lines_gate_child_source
       WHERE backend = ? AND parent_thread_id = ? AND parent_thread_id IS NOT NULL AND source_item_id = ? AND source_item_id IS NOT NULL AND status != 'superseded'`,
    );
    let delta = 0;
    for (const monitorId of touchedNativeIds) {
      if (!hasSubAgent.get(params.storageKey, monitorId)) {
        continue;
      }
      const committedIds = (readCommittedCoverage.all(
        params.backend,
        params.threadId,
        monitorId,
        params.backend,
        params.threadId,
        monitorId,
      ) as Array<{ usage_line_id: string }>).map((row) => row.usage_line_id);
      const wasCovered = committedIds.length > 0;
      let isCovered = committedIds.some((id) => !params.liveLines!.has(id));
      if (!isCovered) {
        for (const line of params.liveLines.values()) {
          if (line.status !== "superseded" && line.sourceItemId === monitorId) {
            isCovered = true;
            break;
          }
        }
      }
      delta += (wasCovered ? 1 : 0) - (isCovered ? 1 : 0);
    }
    return Math.max(0, params.committedOmittedCount + delta);
  }

  private withOmittedAntigravitySubAgentCount(
    params: { backend: ThreadOverlayState["backend"]; threadId: string },
    pricing: ThreadPricingLedgerRead,
  ): ThreadPricingLedgerRead {
    if (params.backend !== "acp:antigravity") {
      return pricing;
    }
    const omittedSubAgentCount = this.readOmittedAntigravitySubAgentCount(params);
    if (omittedSubAgentCount <= 0) {
      return pricing;
    }
    return {
      ...pricing,
      omittedSubAgentCount,
      summaries: pricing.summaries.map((summary) => ({
        ...summary,
        omittedSubAgentCount,
      })),
    };
  }

  private persistThreadUsagePricingRepairsSync(
    repairs: Array<{
      existing: ThreadUsageLineRow;
      repaired: ThreadUsageLineRecord;
    }>,
    onRepriced?: ThreadPricingReadParams["onRepriced"],
  ): void {
    const now = Date.now();
    const updateLine = this.stateDb.raw.prepare(
      `UPDATE thread_usage_lines
       SET
         price_status = @priceStatus,
         price_unavailable_reason = @priceUnavailableReason,
         currency = @currency,
         pricing_catalog_id = @pricingCatalogId,
         pricing_catalog_version = @pricingCatalogVersion,
         pricing_rate_id = @pricingRateId,
         uncached_input_cost_micros = @uncachedInputCostMicros,
         cache_write_input_cost_micros = @cacheWriteInputCostMicros,
         cached_input_cost_micros = @cachedInputCostMicros,
         output_cost_micros = @outputCostMicros,
         provider = @provider,
         total_cost_micros = @totalCostMicros,
         updated_at = @updatedAt
       WHERE usage_line_id = @usageLineId
         AND price_status != 'priced'`,
    );
    const summaryTargets = new Map<
      string,
      {
        backend: string;
        currency: string;
        provider: string;
        threadId: string;
        updatedAt: number;
      }
    >();
    const queueSummary = (target: {
      backend: string;
      currency: string;
      provider: string;
      threadId: string;
      updatedAt: number;
    }): void => {
      summaryTargets.set(
        JSON.stringify([
          target.provider,
          target.backend,
          target.threadId,
          target.currency,
        ]),
        target,
      );
    };

    const changedTurns: ThreadUsageLineRecord[] = [];
    const applyRepairs = this.stateDb.raw.transaction(() => {
      for (const { existing, repaired } of repairs) {
        const result = updateLine.run({
          cacheWriteInputCostMicros:
            repaired.cacheWriteInputCostMicros ?? 0,
          cachedInputCostMicros: repaired.cachedInputCostMicros,
          currency: repaired.currency,
          outputCostMicros: repaired.outputCostMicros,
          priceStatus: repaired.priceStatus,
          priceUnavailableReason: repaired.priceUnavailableReason ?? null,
          pricingCatalogId: repaired.pricingCatalogId ?? null,
          pricingCatalogVersion: repaired.pricingCatalogVersion ?? null,
          pricingRateId: repaired.pricingRateId ?? null,
          provider: repaired.provider,
          totalCostMicros: repaired.totalCostMicros,
          uncachedInputCostMicros: repaired.uncachedInputCostMicros,
          updatedAt: now,
          usageLineId: repaired.usageLineId,
        });
        if (!result.changes) continue;
        if (onRepriced && repaired.scope === "turn" && repaired.turnId && repaired.status !== "superseded") {
          changedTurns.push(repaired);
        }
        const threadId = repaired.parentThreadId ?? repaired.threadId;
        queueSummary({
          backend: existing.backend,
          currency: existing.currency,
          provider: existing.provider,
          threadId: existing.parent_thread_id ?? existing.thread_id,
          updatedAt: now,
        });
        queueSummary({
          backend: repaired.backend,
          currency: repaired.currency,
          provider: repaired.provider,
          threadId,
          updatedAt: now,
        });
      }
      for (const target of summaryTargets.values()) {
        this.readOrInitializeThreadPricingSummarySync(target);
      }
    });
    if (this.stateDb.raw.inTransaction) applyRepairs();
    else applyRepairs.immediate();
    this.pricingRepairGeneration++;
    if (onRepriced) changedTurns.forEach(onRepriced);
  }

  /**
   * Record one observed compaction. Idempotent on `compactionId`, so a
   * re-emitted notification is a no-op rather than a second marker: the
   * marker's whole job is to bound replay accounting, and a duplicate would
   * make a single compaction look like two.
   *
   * Returns true only when a new marker was written, so callers can skip the
   * downstream reconciliation and event emission on a duplicate.
   */
  async recordThreadCompaction(params: {
    compaction: ThreadCompactionRecord;
  }): Promise<boolean> {
    return this.insertThreadCompaction(params.compaction);
  }

  private insertThreadCompaction(compaction: ThreadCompactionRecord): boolean {
    const result = this.stateDb.raw
      .prepare(
        `INSERT INTO thread_compactions (
          compaction_id,
          backend,
          thread_id,
          turn_id,
          item_id,
          observed_at,
          cold_usage_line_id,
          cold_uncached_tokens,
          cold_cost_micros,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(compaction_id) DO NOTHING`,
      )
      .run(
        compaction.compactionId,
        compaction.backend,
        compaction.threadId,
        compaction.turnId ?? null,
        compaction.itemId ?? null,
        compaction.observedAt,
        compaction.coldUsageLineId ?? null,
        compaction.coldUncachedTokens ?? null,
        compaction.coldCostMicros ?? null,
        compaction.updatedAt,
      );
    return result.changes > 0;
  }

  async listThreadCompactions(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<ThreadCompactionRecord[]> {
    return (
      this.stateDb.raw
        .prepare(
          `SELECT * FROM thread_compactions
           WHERE backend = ? AND thread_id = ?
           ORDER BY observed_at ASC, rowid DESC`,
        )
        .all(params.backend, params.threadId) as ThreadCompactionRow[]
    ).map(readThreadCompactionRow);
  }

  async readLatestThreadCompactionAt(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<number | undefined> {
    const row = prepareSqliteRead(this.stateDb.raw,
      `SELECT observed_at FROM thread_compactions WHERE backend = ? AND thread_id = ?
       ORDER BY observed_at DESC LIMIT 1`,
    ).get(params.backend, params.threadId) as { observed_at: number } | undefined;
    return row?.observed_at;
  }

  /**
   * Latest persisted context-window fill for a single thread, using the
   * navigation context index. Returns undefined when a compaction, unsettled
   * ACP compaction, or caller-supplied rewind occurred at or after that turn.
   */
  async readThreadContextWindow(params: {
    backend: AppServerBackendKind;
    threadId: string;
    afterObservedAt?: number;
  }): Promise<{ usedTokens: number; modelContextWindow: number } | undefined> {
    const row = prepareSqliteRead(this.stateDb.raw, `
      SELECT final_context_tokens AS usedTokens,
             model_context_window AS modelContextWindow,
             observed_at AS observedAt
      FROM thread_usage_turns
      WHERE backend = ? AND thread_id = ?
        AND final_context_tokens >= 0 AND model_context_window > 0
      ORDER BY observed_at DESC, rowid DESC
      LIMIT 1
    `).get(params.backend, params.threadId) as {
      usedTokens: number;
      modelContextWindow: number;
      observedAt: number;
    } | undefined;
    if (!row) return undefined;
    const reading = threadContextWindowReading(row.usedTokens, row.modelContextWindow);
    if (!reading) return undefined;
    if (params.afterObservedAt !== undefined && row.observedAt <= params.afterObservedAt) {
      return undefined;
    }
    const latestCompactionAt = await this.readLatestThreadCompactionAt(params);
    if (latestCompactionAt !== undefined && latestCompactionAt >= row.observedAt) {
      return undefined;
    }
    if (isAcpBackendId(params.backend)) {
      const pendingAcpCompaction = prepareSqliteRead(this.stateDb.raw, `
        SELECT observed_at AS observedAt
        FROM thread_usage_turns
        WHERE backend = ? AND thread_id = ?
          AND parent_thread_id IS NULL AND acp_compaction_before_tokens > 0
        ORDER BY completed_at DESC, observed_at DESC
        LIMIT 1
      `).get(params.backend, params.threadId) as { observedAt: number } | undefined;
      if (pendingAcpCompaction && pendingAcpCompaction.observedAt >= row.observedAt) {
        return undefined;
      }
    }
    return {
      usedTokens: reading.totalTokens,
      modelContextWindow: reading.modelContextWindow,
    };
  }

  /**
   * Name the cold replay a compaction caused.
   *
   * Applied to the newest marker that precedes the request and has no
   * attribution yet, because the first priced request after a compaction is the
   * one that re-sent the surviving context uncached. This is what separates a
   * compaction-caused cold replay from one caused by prompt-cache expiry or a
   * long gap between turns — the fold classifies both identically.
   *
   * Usage rows carry cumulative cold-replay totals. A long turn can compact
   * more than once while keeping the same usage-line identity, so each newer
   * marker receives only the delta since the preceding marker attributed to
   * that line. Limiting the candidate to markers newer than that attribution
   * keeps re-emitted rows idempotent without suppressing later compactions.
   */
  attributeThreadCompactionColdReplaySync(params: {
    backend: AppServerBackendKind;
    costMicros: number;
    observedAt: number;
    threadId: string;
    uncachedTokens: number;
    usageLineId: string;
    updatedAt: number;
  }): boolean {
    const result = this.stateDb.raw
      .prepare(
        `WITH prior AS (
           SELECT
             COALESCE(SUM(cold_uncached_tokens), 0) AS uncached_tokens,
             COALESCE(SUM(cold_cost_micros), 0) AS cost_micros,
             COALESCE(MAX(observed_at), -1) AS observed_at
           FROM thread_compactions
           WHERE backend = ? AND thread_id = ? AND cold_usage_line_id = ?
         ), candidate AS (
           SELECT compaction_id FROM thread_compactions
           WHERE backend = ? AND thread_id = ?
             AND cold_usage_line_id IS NULL
             AND observed_at <= ?
             AND observed_at > (SELECT observed_at FROM prior)
           ORDER BY observed_at DESC
           LIMIT 1
         )
         UPDATE thread_compactions
         SET cold_usage_line_id = ?,
             cold_uncached_tokens = MAX(0, ? - (SELECT uncached_tokens FROM prior)),
             cold_cost_micros = MAX(0, ? - (SELECT cost_micros FROM prior)),
             updated_at = ?
         WHERE compaction_id = (SELECT compaction_id FROM candidate)`,
      )
      .run(
        params.backend,
        params.threadId,
        params.usageLineId,
        params.backend,
        params.threadId,
        params.observedAt,
        params.usageLineId,
        params.uncachedTokens,
        params.costMicros,
        params.updatedAt,
      );
    return result.changes > 0;
  }

  private attributeThreadCompactionColdReplayDeltaSync(params: {
    backend: AppServerBackendKind;
    costMicros: number;
    observedAt: number;
    threadId: string;
    uncachedTokens: number;
    usageLineId: string;
    updatedAt: number;
  }): boolean {
    // The usage upsert already reduced the cumulative replay counters to the
    // newly observed delta. Attribute that delta directly so an unchanged
    // cumulative line cannot consume a newer compaction marker.
    const result = this.stateDb.raw
      .prepare(
        `WITH candidate AS (
           SELECT compaction_id FROM thread_compactions
           WHERE backend = ? AND thread_id = ?
             AND cold_usage_line_id IS NULL
             AND observed_at <= ?
           ORDER BY observed_at DESC
           LIMIT 1
         )
         UPDATE thread_compactions
         SET cold_usage_line_id = ?,
             cold_uncached_tokens = MAX(0, ?),
             cold_cost_micros = MAX(0, ?),
             updated_at = ?
         WHERE compaction_id = (SELECT compaction_id FROM candidate)`,
      )
      .run(
        params.backend,
        params.threadId,
        params.observedAt,
        params.usageLineId,
        params.uncachedTokens,
        params.costMicros,
        params.updatedAt,
      );
    return result.changes > 0;
  }

  async attributeThreadCompactionColdReplay(params: {
    backend: AppServerBackendKind;
    costMicros: number;
    observedAt: number;
    threadId: string;
    uncachedTokens: number;
    usageLineId: string;
    updatedAt: number;
  }): Promise<boolean> {
    return this.attributeThreadCompactionColdReplaySync(params);
  }

  async upsertThreadToolInvocation(params: {
    invocation: ThreadToolInvocationRecord;
  }): Promise<ThreadToolInvocationRecord> {
    return this.upsertThreadToolInvocationSync(params);
  }

  async upsertThreadToolInvocations(params: {
    invocations: readonly ThreadToolInvocationRecord[];
  }): Promise<ThreadToolInvocationRecord[]> {
    if (params.invocations.length === 0) {
      return [];
    }
    return this.stateDb.raw.transaction(() =>
      params.invocations.map((invocation) => this.upsertThreadToolInvocationSync({ invocation })),
    )();
  }

  private upsertThreadToolInvocationSync(params: {
    incidentOnly?: boolean;
    invocation: ThreadToolInvocationRecord;
  }): ThreadToolInvocationRecord {
    const invocation = normalizeThreadToolInvocation(params.invocation);
    const existing = this.readThreadToolInvocationSync(invocation.invocationId);
    const merged = existing
      ? mergeThreadToolInvocationForUpsert(invocation, existing)
      : invocation;

    this.stateDb.raw
      .prepare(
        `INSERT INTO thread_tool_invocations (
          invocation_id,
          finding_id,
          backend,
          thread_id,
          turn_id,
          item_id,
          tool_name,
          normalized_command,
          category,
          status,
          started_at,
          completed_at,
          observed_at,
          updated_at,
          session_id,
          process_id,
          exit_code,
          output_chars,
          output_lines,
          estimated_output_tokens,
          warning_lines,
          error_lines,
          info_lines,
          debug_lines,
          output_truncated,
          output_state,
          source,
          incident_only,
          noisy,
          noisy_reason,
          suggested_prompt
        ) VALUES (
          @invocationId,
          @findingId,
          @backend,
          @threadId,
          @turnId,
          @itemId,
          @toolName,
          @normalizedCommand,
          @category,
          @status,
          @startedAt,
          @completedAt,
          @observedAt,
          @updatedAt,
          @sessionId,
          @processId,
          @exitCode,
          @outputChars,
          @outputLines,
          @estimatedOutputTokens,
          @warningLines,
          @errorLines,
          @infoLines,
          @debugLines,
          @outputTruncated,
          @outputState,
          @source,
          @incidentOnly,
          @noisy,
          @noisyReason,
          @suggestedPrompt
        )
        ON CONFLICT(invocation_id) DO UPDATE SET
          backend = excluded.backend,
          finding_id = excluded.finding_id,
          thread_id = excluded.thread_id,
          turn_id = excluded.turn_id,
          item_id = excluded.item_id,
          tool_name = excluded.tool_name,
          normalized_command = excluded.normalized_command,
          category = excluded.category,
          status = excluded.status,
          started_at = CASE
            WHEN thread_tool_invocations.started_at IS NULL THEN excluded.started_at
            WHEN excluded.started_at IS NULL THEN thread_tool_invocations.started_at
            ELSE MIN(thread_tool_invocations.started_at, excluded.started_at)
          END,
          completed_at = excluded.completed_at,
          observed_at = MAX(thread_tool_invocations.observed_at, excluded.observed_at),
          updated_at = excluded.updated_at,
          session_id = COALESCE(excluded.session_id, thread_tool_invocations.session_id),
          process_id = COALESCE(excluded.process_id, thread_tool_invocations.process_id),
          exit_code = COALESCE(excluded.exit_code, thread_tool_invocations.exit_code),
          output_chars = excluded.output_chars,
          output_lines = excluded.output_lines,
          estimated_output_tokens = excluded.estimated_output_tokens,
          warning_lines = excluded.warning_lines,
          error_lines = excluded.error_lines,
          info_lines = excluded.info_lines,
          debug_lines = excluded.debug_lines,
          output_truncated = excluded.output_truncated,
          output_state = excluded.output_state,
          source = excluded.source,
          incident_only = MAX(thread_tool_invocations.incident_only, excluded.incident_only),
          noisy = excluded.noisy,
          noisy_reason = excluded.noisy_reason,
          suggested_prompt = excluded.suggested_prompt`,
      )
      .run({ ...toThreadToolInvocationRowParams(merged), incidentOnly: params.incidentOnly ? 1 : 0 });

    return merged;
  }

  async markThreadToolInvocationNoisy(params: {
    invocationId: string;
    reason: string;
  }): Promise<void> {
    this.stateDb.raw
      .prepare(
        `UPDATE thread_tool_invocations
         SET noisy = 1, noisy_reason = ?, updated_at = ?
         WHERE invocation_id = ?`,
      )
      .run(params.reason, Date.now(), params.invocationId);
  }

  async markThreadToolInvocationsNoisy(params: {
    invocationIds: string[];
    reason: string;
  }): Promise<void> {
    if (params.invocationIds.length === 0) {
      return;
    }
    this.stateDb.raw.transaction(() => {
      this.markThreadToolInvocationsNoisySync(params);
    })();
  }

  private markThreadToolInvocationsNoisySync(params: {
    invocationIds: string[];
    reason: string;
  }): void {
    const update = this.stateDb.raw.prepare(
      `UPDATE thread_tool_invocations
       SET noisy = 1, noisy_reason = ?, updated_at = ?
       WHERE invocation_id = ?`,
    );
    const updatedAt = Date.now();
    for (const invocationId of new Set(params.invocationIds)) {
      update.run(params.reason, updatedAt, invocationId);
    }
  }

  async upsertThreadToolInvocationAlert(params: {
    alert: ThreadToolInvocationAlert;
  }): Promise<ThreadToolInvocationAlert> {
    return this.upsertThreadToolInvocationAlertSync(params);
  }

  private upsertThreadToolInvocationAlertSync(params: {
    alert: ThreadToolInvocationAlert;
  }): ThreadToolInvocationAlert {
    const alert = normalizeThreadToolInvocationAlert(params.alert);
    this.stateDb.raw
      .prepare(
        `INSERT INTO thread_tool_invocation_alerts (
          alert_id,
          backend,
          thread_id,
          turn_id,
          kind,
          severity,
          tool_name,
          session_id,
          process_id,
          first_observed_at,
          last_observed_at,
          invocation_count,
          invocation_ids,
          total_output_chars,
          estimated_output_tokens,
          worst_invocation_id,
          worst_output_chars,
          average_interval_ms,
          message,
          suggested_prompt,
          created_at,
          updated_at
        ) VALUES (
          @alertId,
          @backend,
          @threadId,
          @turnId,
          @kind,
          @severity,
          @toolName,
          @sessionId,
          @processId,
          @firstObservedAt,
          @lastObservedAt,
          @invocationCount,
          @invocationIds,
          @totalOutputChars,
          @estimatedOutputTokens,
          @worstInvocationId,
          @worstOutputChars,
          @averageIntervalMs,
          @message,
          @suggestedPrompt,
          @createdAt,
          @updatedAt
        )
        ON CONFLICT(alert_id) DO UPDATE SET
          backend = excluded.backend,
          thread_id = excluded.thread_id,
          turn_id = excluded.turn_id,
          kind = excluded.kind,
          severity = excluded.severity,
          tool_name = excluded.tool_name,
          session_id = COALESCE(excluded.session_id, thread_tool_invocation_alerts.session_id),
          process_id = COALESCE(excluded.process_id, thread_tool_invocation_alerts.process_id),
          first_observed_at = MIN(thread_tool_invocation_alerts.first_observed_at, excluded.first_observed_at),
          last_observed_at = MAX(thread_tool_invocation_alerts.last_observed_at, excluded.last_observed_at),
          invocation_count = excluded.invocation_count,
          invocation_ids = excluded.invocation_ids,
          total_output_chars = excluded.total_output_chars,
          estimated_output_tokens = excluded.estimated_output_tokens,
          worst_invocation_id = excluded.worst_invocation_id,
          worst_output_chars = excluded.worst_output_chars,
          average_interval_ms = excluded.average_interval_ms,
          message = excluded.message,
          suggested_prompt = excluded.suggested_prompt,
          updated_at = excluded.updated_at`,
      )
      .run(toThreadToolInvocationAlertRowParams(alert));
    return alert;
  }

  private readonly toolTurnEvidence = new ToolTurnEvidence();

  observeToolCompletion(row: ThreadToolInvocationRecord, incident: boolean) {
    this.toolTurnEvidence.observe(row, incident);
  }

  finishToolTurn(backend: string, threadId: string, turnId: string) {
    this.toolTurnEvidence.finish(this.stateDb.raw, backend, threadId, turnId);
  }

  async persistThreadToolInvocationBoundary(params: {
    evidence?: ThreadToolInvocationRecord[];
    alerts: ThreadToolInvocationAlert[];
    invocation: ThreadToolInvocationRecord;
    noisyInvocationIds?: string[];
    noisyReason?: string;
  }): Promise<ThreadToolInvocationRecord> {
    let stored: ThreadToolInvocationRecord | undefined;
    this.stateDb.raw.transaction(() => {
      for (const invocation of params.evidence ?? []) {
        this.upsertThreadToolInvocationSync({ invocation, incidentOnly: true });
      }
      stored = this.upsertThreadToolInvocationSync({
        incidentOnly: true,
        invocation: params.invocation,
      });
      if (
        params.noisyInvocationIds?.length
        && params.noisyReason
      ) {
        this.markThreadToolInvocationsNoisySync({
          invocationIds: params.noisyInvocationIds,
          reason: params.noisyReason,
        });
      }
      for (const alert of params.alerts) {
        this.upsertThreadToolInvocationAlertSync({ alert });
      }
    })();
    if (!stored) {
      throw new Error("Tool invocation boundary transaction did not run");
    }
    this.toolTurnEvidence.retain(stored);
    for (const row of params.evidence ?? []) this.toolTurnEvidence.retain(row);
    return stored;
  }

  async readTokenMiserLegacyReplayCounts(
    params: Parameters<typeof readTokenMiserLegacyReplayCounts>[1],
  ): Promise<Map<string, Map<string, number>>> {
    return readTokenMiserLegacyReplayCounts(this.stateDb.raw, params);
  }

  async readThreadToolAccounting(params: {
    backend: ThreadOverlayState["backend"];
    includeAllInvocations?: boolean;
    threadId: string;
  }): Promise<ThreadToolAccounting> {
    const invocationLimit = params.includeAllInvocations ? -1 : 200;
    const invocationRows = this.stateDb.raw
      .prepare(
        `SELECT *
         FROM thread_tool_invocations
         WHERE backend = ?
           AND thread_id = ?
         ORDER BY observed_at DESC, invocation_id DESC
         LIMIT ?`,
      )
      .all(
        params.backend,
        params.threadId,
        invocationLimit,
      ) as ThreadToolInvocationRow[];
    const summaryRows = this.stateDb.raw
      .prepare(
        `SELECT
           category,
           tool_name,
           COUNT(*) AS invocation_count,
           COALESCE(SUM(output_chars), 0) AS output_chars,
           COALESCE(SUM(output_lines), 0) AS output_lines,
           COALESCE(SUM(estimated_output_tokens), 0) AS estimated_output_tokens,
           COALESCE(SUM(warning_lines), 0) AS warning_lines,
           COALESCE(SUM(error_lines), 0) AS error_lines,
           COALESCE(SUM(info_lines), 0) AS info_lines,
           COALESCE(SUM(debug_lines), 0) AS debug_lines,
           COALESCE(SUM(CASE WHEN noisy = 1 THEN 1 ELSE 0 END), 0) AS noisy_invocation_count,
           MAX(observed_at) AS last_observed_at
         FROM thread_tool_invocations
         WHERE backend = ?
           AND thread_id = ?
         GROUP BY category, tool_name
         ORDER BY estimated_output_tokens DESC, output_chars DESC
         LIMIT 50`,
      )
      .all(params.backend, params.threadId) as ThreadToolInvocationSummaryRow[];
    const alertRows = this.stateDb.raw
      .prepare(
        `SELECT *
         FROM thread_tool_invocation_alerts
         WHERE backend = ?
           AND thread_id = ?
         ORDER BY updated_at DESC, alert_id DESC
         LIMIT 20`,
      )
      .all(params.backend, params.threadId) as ThreadToolInvocationAlertRow[];
    const analysisRow = this.stateDb.raw
      .prepare(
        `SELECT * FROM thread_tool_analysis
         WHERE backend = ? AND thread_id = ?`,
      )
      .get(params.backend, params.threadId) as ThreadToolAnalysisRow | undefined;

    return {
      ...(analysisRow ? { analysis: threadToolAnalysisFromRow(analysisRow) } : {}),
      alerts: alertRows.map(threadToolInvocationAlertFromRow),
      invocations: this.toolTurnEvidence.decorate(
        this.stateDb.raw, params.backend, params.threadId, invocationRows.map(threadToolInvocationFromRow),
      ),
      summaries: summaryRows.map(threadToolInvocationSummaryFromRow),
    };
  }

  async persistThreadToolHistoryAnalysis(params: {
    backend: ThreadOverlayState["backend"];
    coverage: ThreadToolAnalysisCoverage;
    invocations: ThreadToolInvocationRecord[];
    threadId: string;
  }): Promise<void> {
    this.stateDb.raw.transaction(() => {
      this.stateDb.raw
        .prepare(
          `DELETE FROM thread_tool_invocations
           WHERE backend = ? AND thread_id = ? AND source = 'history'`,
        )
        .run(params.backend, params.threadId);
      for (const invocation of params.invocations) {
        this.upsertThreadToolInvocationSync({ invocation });
      }
      this.stateDb.raw
        .prepare(
          `INSERT INTO thread_tool_analysis (
            backend, thread_id, analyzer_version, analyzed_at, completeness,
            entry_count, invocation_count, missing_output_count, page_count,
            scanned_through, explanation
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(backend, thread_id) DO UPDATE SET
            analyzer_version = excluded.analyzer_version,
            analyzed_at = excluded.analyzed_at,
            completeness = excluded.completeness,
            entry_count = excluded.entry_count,
            invocation_count = excluded.invocation_count,
            missing_output_count = excluded.missing_output_count,
            page_count = excluded.page_count,
            scanned_through = excluded.scanned_through,
            explanation = excluded.explanation`,
        )
        .run(
          params.backend,
          params.threadId,
          params.coverage.analyzerVersion,
          params.coverage.analyzedAt,
          params.coverage.completeness,
          params.coverage.entryCount,
          params.coverage.invocationCount,
          params.coverage.missingOutputCount,
          params.coverage.pageCount,
          params.coverage.scannedThrough ?? null,
          params.coverage.explanation ?? null,
        );
    })();
  }

  readRecentThreadToolInvocations(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    toolName: string;
    since: number;
    sessionId?: string;
    processId?: string;
    limit?: number;
  }): ThreadToolInvocationRecord[] {
    const rows = this.stateDb.raw
      .prepare(
        `SELECT *
         FROM thread_tool_invocations
         WHERE backend = @backend
           AND thread_id = @threadId
           AND tool_name = @toolName
           AND observed_at >= @since
           AND (@sessionId IS NULL OR session_id = @sessionId)
           AND (@processId IS NULL OR process_id = @processId)
         ORDER BY observed_at DESC, invocation_id DESC
         LIMIT @limit`,
      )
      .all({
        backend: params.backend,
        limit: params.limit ?? 12,
        processId: params.processId ?? null,
        sessionId: params.sessionId ?? null,
        since: params.since,
        threadId: params.threadId,
        toolName: params.toolName,
      }) as ThreadToolInvocationRow[];
    return rows.map(threadToolInvocationFromRow);
  }

  async upsertThreadMessageOrigin(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    messageId: string;
    origin: AppServerThreadMessageOrigin;
    createdAt?: number;
  }): Promise<void> {
    this.stateDb.raw
      .prepare(
        `INSERT INTO thread_message_origins(
           backend,
           thread_id,
           message_id,
           created_at,
           payload
         ) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(backend, thread_id, message_id) DO UPDATE SET
           created_at = excluded.created_at,
           payload = excluded.payload`,
      )
      .run(
        params.backend,
        params.threadId,
        params.messageId,
        params.createdAt ?? Date.now(),
        JSON.stringify(params.origin),
      );
  }

  async readThreadMessageOrigins(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    messageIds: string[];
  }): Promise<Record<string, AppServerThreadMessageOrigin>> {
    const messageIds = [
      ...new Set(
        params.messageIds.map((messageId) => messageId.trim()).filter(Boolean),
      ),
    ];
    if (messageIds.length === 0) {
      return {};
    }
    const rows = this.stateDb.raw
      .prepare(
        `SELECT message_id, payload
         FROM thread_message_origins
         WHERE backend = ?
           AND thread_id = ?
           AND message_id IN (SELECT value FROM json_each(?))`,
      )
      .all(params.backend, params.threadId, JSON.stringify(messageIds)) as Array<{
        message_id: string;
        payload: string;
      }>;
    return Object.fromEntries(
      rows.map((row) => [
        row.message_id,
        JSON.parse(row.payload) as AppServerThreadMessageOrigin,
      ]),
    );
  }

  // Per-turn metadata lives on thread_usage_turns. The turn record is refreshed
  // via COALESCE and is immune to the line supersession lifecycle, so a
  // transcript-hydration line can supersede the live line without dropping
  // start timing or observed replay tallies. Attach it back onto displayed
  // lines at read time so the renderer can compute finished durations and keep
  // reading observed fields off ThreadUsageLineRecord. Pricing summaries omit
  // these fields. Seek the displayed keys in the turn primary key while keeping
  // the backend and thread-family scope across providers.
  private attachUsageTurnMetadataSync(
    backend: string,
    threadId: string,
    lines: ThreadUsageLineRecord[],
  ): void {
    const usageTurnIds = new Set<string>();
    for (const line of lines) {
      if (line.usageTurnId) {
        usageTurnIds.add(line.usageTurnId);
      }
    }
    if (usageTurnIds.size === 0) {
      return;
    }
    const turnRows = prepareSqliteRead(
        this.stateDb.raw,
        `SELECT usage_turn_id,
                started_at,
                completed_at,
                observed_cold_replay_count,
                observed_cold_replay_uncached_tokens,
                observed_hot_replay_cached_tokens,
                observed_hot_replay_count,
                final_context_tokens,
                peak_context_tokens,
                model_context_window
           FROM json_each(?) AS requested
          CROSS JOIN thread_usage_turns AS turn ON turn.usage_turn_id = requested.value
          WHERE backend = ?
            AND (thread_id = ? OR parent_thread_id = ?)`,
      )
      .all(JSON.stringify([...usageTurnIds]), backend, threadId, threadId) as UsageTurnMetadataRow[];
    applyUsageTurnMetadata(lines, turnRows);
  }

  /**
   * The ledger rows that price a batch of Token Miser gates: rows naming a
   * gate as their source item, and this thread's own rows for a gate's turn.
   * Those are the only rows `indexTokenMiserPricingLines` lookups return, so
   * this gives them the whole-ledger read's rows, order, turn metadata, and
   * repricing. Seek each key within the family, then deduplicate rowids before
   * loading and sorting the matching lines.
   */
  async readTokenMiserGatePricingLines(params: {
    backend: ThreadOverlayState["backend"];
    sourceItemIds: readonly string[];
    threadId: string;
    turnIds: readonly string[];
  }): Promise<ThreadUsageLineRecord[]> {
    if (params.sourceItemIds.length === 0 && params.turnIds.length === 0) {
      return [];
    }
    const keys = {
      backend: params.backend,
      threadId: params.threadId,
      sourceItemIds: JSON.stringify(params.sourceItemIds),
      turnIds: JSON.stringify(params.turnIds),
    };
    const readMatches = () => prepareSqliteRead(
        this.stateDb.raw,
        `WITH matches AS (
           SELECT rowid FROM thread_usage_lines INDEXED BY idx_thread_usage_lines_source
           WHERE backend = @backend AND thread_id = @threadId AND status != 'superseded'
             AND source_item_id IN (SELECT value FROM json_each(@sourceItemIds))
           UNION
           SELECT rowid FROM thread_usage_lines INDEXED BY idx_thread_usage_lines_turn
           WHERE backend = @backend AND thread_id = @threadId AND status != 'superseded'
             AND turn_id IN (SELECT value FROM json_each(@turnIds))
           UNION
           SELECT rowid FROM thread_usage_lines INDEXED BY idx_thread_usage_lines_gate_usage_turn
           WHERE backend = @backend AND thread_id = @threadId AND status != 'superseded'
             AND usage_turn_id IN (SELECT value FROM json_each(@turnIds))
           UNION
           SELECT rowid FROM thread_usage_lines INDEXED BY idx_thread_usage_lines_gate_child_source
           WHERE backend = @backend AND parent_thread_id = @threadId AND status != 'superseded'
             AND thread_id != @threadId
             AND source_item_id IN (SELECT value FROM json_each(@sourceItemIds))
         )
         SELECT line.*
           FROM matches CROSS JOIN thread_usage_lines AS line ON line.rowid = matches.rowid
          ORDER BY line.created_at DESC, line.usage_line_id DESC`,
      )
      .all(keys) as ThreadUsageLineRow[];
    let lines = readMatches().map(threadUsageLineFromRow);
    // Preserve the whole-ledger read's retry barriers and fixed point. Just
    // repricing the matched rows would skip a newer no-progress batch and
    // disagree with the thread savings total. Priced history is unnecessary.
    if (lines.some((line) => line.priceStatus !== "priced")) {
      await this.repriceThreadUsageHistory(params);
      // The retry can yield. A peer may have priced or superseded a matched
      // row even when this reader itself made no repair.
      lines = readMatches().map(threadUsageLineFromRow);
    }
    this.attachUsageTurnMetadataSync(params.backend, params.threadId, lines);
    return lines;
  }

  /**
   * The full read's ten-row retry policy over sparse indexes of unpriced
   * rows. Scoped accounting stops as soon as all requested repairs are
   * staged. Page in ledger order and yield between groups, with one repair
   * transaction per pass, exactly as materializeThreadPricing does.
   */
  private isThreadRepriceUnchanged(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
  }): boolean {
    const db = this.stateDb.raw;
    const key = buildThreadIdentityKey(params.backend, params.threadId);
    const memo = this.unrepriceableThreadLedgerVersions.get(key);
    if (!memo) return false;
    const versions = sqliteUsageLedgerVersions(db);
    if (!versions) return false;
    const ledgerVersion = versions.get(params.threadId) ?? 0;
    const dataVersion = db.pragma("data_version", { simple: true }) as number;
    return memo.ledgerVersion === ledgerVersion && memo.dataVersion === dataVersion;
  }

  private markThreadRepriceUnchanged(
    params: { backend: ThreadOverlayState["backend"]; threadId: string },
    ledgerVersion: number,
    dataVersion: number,
  ): void {
    const key = buildThreadIdentityKey(params.backend, params.threadId);
    this.unrepriceableThreadLedgerVersions.delete(key);
    this.unrepriceableThreadLedgerVersions.set(key, { ledgerVersion, dataVersion });
    while (this.unrepriceableThreadLedgerVersions.size > 1_024) {
      this.unrepriceableThreadLedgerVersions.delete(
        this.unrepriceableThreadLedgerVersions.keys().next().value!,
      );
    }
  }

  private repriceThreadUsageHistory(
    params: ThreadPricingReadParams,
    readRequestedRepairs?: () => Set<string>,
  ): void | Promise<void> {
    if (!readRequestedRepairs && this.isThreadRepriceUnchanged(params)) {
      return;
    }
    const batches = this.threadUsagePricingRepairBatches(params, readRequestedRepairs);
    if (batches.next().done) return;
    // Only a repair outside a caller-owned transaction yields a batch.
    return (async () => {
      do {
        await yieldToEventLoop();
      } while (!batches.next().done);
    })();
  }

  private *threadUsagePricingRepairBatches(
    params: ThreadPricingReadParams,
    readRequestedRepairs?: () => Set<string>,
  ): Generator<void> {
    const db = this.stateDb.raw;
    const versions = sqliteUsageLedgerVersions(db);
    const select = prepareSqliteRead(db,
      `SELECT * FROM (
         SELECT * FROM thread_usage_lines INDEXED BY idx_thread_usage_lines_unpriced_thread
         WHERE backend = ? AND thread_id = ? AND status != 'superseded'
           AND price_status != 'priced'
           AND (created_at, usage_line_id) < (?, ?)
         UNION ALL
         SELECT * FROM thread_usage_lines INDEXED BY idx_thread_usage_lines_unpriced_parent
         WHERE backend = ? AND parent_thread_id = ? AND thread_id != ?
           AND status != 'superseded' AND price_status != 'priced'
           AND (created_at, usage_line_id) < (?, ?)
       ) ORDER BY created_at DESC, usage_line_id DESC LIMIT ?`,
    );
    for (;;) {
      const version = versions?.get(params.threadId) ?? 0;
      const dataVersion = db.pragma("data_version", { simple: true });
      const requested = readRequestedRepairs?.();
      if (requested?.size === 0) return;
      const repairs: Array<{ existing: ThreadUsageLineRow; repaired: ThreadUsageLineRecord }> = [];
      let cursor = { created_at: Number.MAX_VALUE, usage_line_id: "" };
      let stale = false;
      for (;;) {
        const rows = select.all(
          params.backend, params.threadId, cursor.created_at, cursor.usage_line_id,
          params.backend, params.threadId, params.threadId, cursor.created_at, cursor.usage_line_id,
          THREAD_PRICING_LAZY_REPRICE_BATCH_SIZE,
        ) as ThreadUsageLineRow[];
        const lines = rows.map(threadUsageLineFromRow);
        this.attachUsageTurnMetadataSync(params.backend, params.threadId, lines);
        const before = repairs.length;
        for (let index = 0; index < rows.length; index += 1) {
          const repaired = repriceTokenUsageLine(lines[index]!);
          if (repaired.priceStatus === "priced") {
            repairs.push({ existing: rows[index]!, repaired });
            if (requested?.delete(repaired.usageLineId) && requested.size === 0) break;
          }
        }
        if (requested?.size === 0 || repairs.length === before
          || rows.length < THREAD_PRICING_LAZY_REPRICE_BATCH_SIZE) break;
        cursor = rows.at(-1)!;
        // Never yield a caller-owned transaction. Outside one, restart a
        // stale pass instead of persisting prices derived before a local or
        // peer ledger edit. The generation includes raw SQL and rollbacks.
        if (!db.inTransaction && versions) {
          yield;
          stale = version !== (versions.get(params.threadId) ?? 0)
            || dataVersion !== db.pragma("data_version", { simple: true });
          if (stale) break;
        }
      }
      if (stale) continue;
      if (repairs.length === 0) {
        if (!readRequestedRepairs && !db.inTransaction && versions) {
          this.markThreadRepriceUnchanged(params, version, dataVersion as number);
        }
        return;
      }
      this.persistThreadUsagePricingRepairsSync(repairs, params.onRepriced);
      if (requested?.size === 0) return;
      // Repairs regroup the remaining unpriced rows. The old recursive full
      // read retries from the newest row too, until a pass makes no progress.
      if (!db.inTransaction && versions) yield;
    }
  }

  async upsertThreadSubAgent(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    subAgent: ThreadSubAgentSummary;
  }): Promise<void> {
    await this.upsertThreadSubAgents({
      backend: params.backend,
      threadId: params.threadId,
      subAgents: [params.subAgent],
    });
  }

  /**
   * Per-card upsert keyed by `monitorId`. Its cost does not depend on how many
   * cards the thread already has, and it never rewrites the parent overlay.
   */
  async upsertThreadSubAgents(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    subAgents: ThreadSubAgentSummary[];
    expectedGateMetadata?: ReadonlyMap<string, { objectId: string; payload: string }>;
  }): Promise<string[] | void> {
    if (params.subAgents.length === 0) return;
    const storageKey = encodeThreadIdentityKeyForStorage(
      buildThreadIdentityKey(params.backend, params.threadId),
    );
    // Immediate: the legacy-card check reads before it writes, and upgrading a
    // read snapshot fails at once (SQLITE_BUSY_SNAPSHOT) if another instance
    // committed in between.
    return this.stateDb.raw.transaction(() => {
      this.subAgentTable.moveLegacyCards(storageKey);
      const expected = params.expectedGateMetadata;
      if (!expected) {
        this.subAgentTable.upsert(storageKey, params.subAgents);
        return;
      }
      // Check the exact source records under the same writer lock as the
      // card upsert. A second connection can advance or remove a gate after
      // its page was read, regardless of the card's display timestamp.
      const rows = this.stateDb.raw.prepare(`SELECT gate.object_id, gate.payload
        FROM json_each(?) AS requested
        CROSS JOIN token_miser_objects AS gate ON gate.object_id = requested.value
        WHERE gate.thread_id = ?`)
        .all(JSON.stringify([...expected.values()].map(({ objectId }) => objectId)), params.threadId) as Array<{
        object_id: string;
        payload: string;
      }>;
      const current = new Map(rows.map((row) => [row.object_id, row.payload]));
      const changedGates: string[] = [];
      this.subAgentTable.upsert(storageKey, params.subAgents.filter(({ monitorId }) => {
        const snapshot = expected.get(monitorId);
        if (!snapshot) return false;
        const payload = current.get(snapshot.objectId);
        if (payload === snapshot.payload) return true;
        if (payload !== undefined) changedGates.push(snapshot.objectId);
        return false;
      }));
      return changedGates;
    }).immediate();
  }

  async getThreadSubAgent(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    monitorId: string;
  }): Promise<ThreadSubAgentSummary | undefined> {
    const storageKey = this.subAgentStorageKey(params);
    return this.subAgentTable.get(storageKey, params.monitorId);
  }

  /**
   * Thread identity keys that are finished PwrAgent monitor workers. A worker
   * runs in its parent's checkout; once its every card has ended it no longer
   * uses that checkout. A card the legacy move has not reached yet is not
   * read, so its worker stays a checkout user, the safe direction.
   */
  async listFinishedMonitorWorkerThreadKeys(threadKeys: readonly string[]): Promise<string[]> {
    return [...this.subAgentTable.finishedMonitorWorkerThreadKeys(threadKeys)];
  }

  /**
   * Every card on the thread, newest first. Prefer `getThreadSubAgent` or
   * `listActiveThreadSubAgents`; this one grows with the thread's history.
   */
  async listThreadSubAgents(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    excludeTokenMiser?: boolean;
  }): Promise<ThreadSubAgentSummary[]> {
    const storageKey = this.subAgentStorageKey(params);
    return this.subAgentTable.list(storageKey, { excludeTokenMiser: params.excludeTokenMiser });
  }

  /** The named cards that exist, in no particular order; one keyed read. */
  async getThreadSubAgents(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    monitorIds: readonly string[];
  }): Promise<ThreadSubAgentSummary[]> {
    if (params.monitorIds.length === 0) return [];
    return this.subAgentTable.getMany(this.subAgentStorageKey(params), params.monitorIds);
  }

  /**
   * The sub-agents panel's lens counts and one lens page, from the lens index.
   * `excludeMonitorIds` leaves out cards the caller replaces with live state.
   * `visibleSince` is the oldest activity a finished native worker can have
   * and still show; see `isThreadSubAgentVisibleInPanel`.
   */
  async readThreadSubAgentLensCounts(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    visibleSince: number;
    excludeMonitorIds?: readonly string[];
  }): Promise<Record<SubAgentLens, number>> {
    return this.subAgentTable.lensCounts(this.subAgentStorageKey(params), params.visibleSince, params.excludeMonitorIds);
  }

  async listThreadSubAgentLensPage(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    lens: SubAgentLens;
    visibleSince: number;
    excludeMonitorIds?: readonly string[];
    offset: number;
    limit: number;
  }): Promise<ThreadSubAgentSummary[]> {
    return this.subAgentTable.lensPage({ ...params, storageKey: this.subAgentStorageKey(params) });
  }

  /**
   * One page of every card on the thread, newest first (`createdAt`
   * descending, then monitor id). `excludeMonitorIds` leaves out cards the
   * caller replaces with live state.
   */
  async listThreadSubAgentPage(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    excludeMonitorIds?: readonly string[];
    offset: number;
    limit: number;
  }): Promise<ThreadSubAgentSummary[]> {
    return this.subAgentTable.page({ ...params, storageKey: this.subAgentStorageKey(params) });
  }

  async listEndedThreadTaskMonitors(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    limit: number;
    includeReviewEvidence?: boolean;
  }): Promise<ThreadSubAgentSummary[]> {
    return this.subAgentTable.endedMonitors(this.subAgentStorageKey(params), params.limit, params.includeReviewEvidence);
  }

  /** Sums over every Token Miser gate card, kept on write; reads no card. */
  async readThreadTokenMiserGateTotals(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
  }): Promise<TokenMiserGateAccountingTotals> {
    const key = this.subAgentStorageKey(params);
    this.subAgentTable.initializeGateTotals(key);
    return this.subAgentTable.gateTotals(key);
  }

  /** Cards whose `monitorId` starts with `monitorIdPrefix`, keyed by thread id. */
  async listThreadSubAgentsByMonitorIdPrefix(params: {
    backend: ThreadOverlayState["backend"];
    threadIds: readonly string[];
    monitorIdPrefix: string;
    visibleSince?: number;
  }): Promise<Record<string, ThreadSubAgentSummary[]>> {
    const keys = [...new Set(params.threadIds)].map((threadId) => ({
      threadId,
      storageKey: this.subAgentStorageKey({ backend: params.backend, threadId }),
    }));
    const cards = this.subAgentTable.listByMonitorIdPrefix(
      keys.map((key) => key.storageKey),
      params.monitorIdPrefix,
      params.visibleSince !== undefined ? { visibleSince: params.visibleSince } : undefined,
    );
    const result: Record<string, ThreadSubAgentSummary[]> = {};
    for (const { threadId, storageKey } of keys) {
      const found = cards.get(storageKey);
      if (found) result[threadId] = found;
    }
    return result;
  }

  async dismissFailedThreadSubAgents(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    attempts: readonly FailedSubAgentAttempt[];
  }): Promise<number> {
    if (params.attempts.length === 0) return 0;
    // As with detail reads, bring any legacy cards into the table first.
    return this.subAgentTable.dismissFailures(this.subAgentStorageKey(params), params.attempts);
  }

  /** Unfinished cards and undismissed failures, from the attention index. */
  async listActiveThreadSubAgents(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
  }): Promise<ThreadSubAgentSummary[]> {
    const storageKey = this.subAgentStorageKey(params);
    return this.subAgentTable.listAttention(storageKey);
  }

  async listArchiveActiveSubAgentThreadIds(params: {
    backend: ThreadOverlayState["backend"];
    threadIds: string[];
    statuses: readonly string[];
  }): Promise<string[]> {
    if (params.threadIds.length > 25) throw new Error("Archive subagent slice exceeded 25 identities.");
    const keys = params.threadIds.map((threadId) => ({ threadId,
      storageKey: encodeThreadIdentityKeyForStorage(buildThreadIdentityKey(params.backend, threadId)),
    }));
    const active = new Set(this.subAgentTable.listAttentionThreadKeys(keys.map((key) => key.storageKey), params.statuses));
    return keys.filter((key) => active.has(key.storageKey)).map((key) => key.threadId);
  }

  /** Changes on every card write, without reading or hashing any card. */
  async readThreadSubAgentRevision(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
  }): Promise<{ revision: number; count: number }> {
    const storageKey = this.subAgentStorageKey(params);
    return this.subAgentTable.revision(storageKey);
  }

  /**
   * The one-time move of cards out of `threads.payload`, in slices of about
   * `byteBudget` payload bytes with the event loop free between them. A no-op
   * once the profile's marker is set, so later launches do no scanning.
   */
  async moveLegacyThreadSubAgents(options?: {
    byteBudget?: number;
    yieldBetweenSlices?: () => Promise<void>;
  }): Promise<{ slices: number }> {
    return await this.runLegacyPayloadMove(
      () => this.subAgentTable.isMoveComplete(),
      (cursor, byteBudget) => this.subAgentTable.moveLegacyCardsSlice(cursor, byteBudget),
      options,
    );
  }

  private async runLegacyPayloadMove(
    isComplete: () => boolean,
    moveSlice: (cursor: number, byteBudget: number) => number | undefined,
    options?: { byteBudget?: number; yieldBetweenSlices?: () => Promise<void> },
  ): Promise<{ slices: number }> {
    const byteBudget = options?.byteBudget ?? 4 * 1024 * 1024;
    const yieldBetweenSlices = options?.yieldBetweenSlices
      ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
    let cursor: number | undefined = 0;
    let slices = 0;
    while (cursor !== undefined && !isComplete()) {
      cursor = moveSlice(cursor, byteBudget);
      slices += 1;
      if (cursor !== undefined) {
        // Keep the WAL near one slice's size instead of the whole move's.
        this.stateDb.raw.pragma("wal_checkpoint(PASSIVE)");
        await yieldBetweenSlices();
      }
    }
    return { slices };
  }

  private subAgentStorageKey(params: { backend: ThreadOverlayState["backend"]; threadId: string }): string {
    const storageKey = encodeThreadIdentityKeyForStorage(
      buildThreadIdentityKey(params.backend, params.threadId),
    );
    this.subAgentTable.moveLegacyCards(storageKey);
    return storageKey;
  }

  async mutateThreadReactions(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    mutation: ThreadReactionMutation;
    maxReactions?: number;
  }): Promise<
    | {
        ok: true;
        state: ThreadOverlayState;
        previousReactions: string[];
        reactions: string[];
        changed: boolean;
        added: string[];
        removed: string[];
      }
    | {
        ok: false;
        code: "max_reactions_exceeded";
        message: string;
      }
  > {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const defaultOverlay = (): ThreadOverlayState => ({
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    });
    const prechecked = this.getThread(threadKey) ?? defaultOverlay();
    const precheckApplied = applyThreadReactionMutation(prechecked.reactions, params.mutation, {
      maxReactions: params.maxReactions,
    });
    if (!precheckApplied.ok) {
      return {
        ok: false,
        code: precheckApplied.code,
        message: precheckApplied.message,
      };
    }
    if (!precheckApplied.changed) {
      return {
        ok: true,
        state: prechecked.reactions ? prechecked : { ...prechecked, reactions: [] },
        previousReactions: precheckApplied.previousReactions,
        reactions: precheckApplied.reactions,
        changed: false,
        added: [],
        removed: [],
      };
    }
    // Re-read and re-evaluate inside an IMMEDIATE write transaction so
    // concurrent WAL writers cannot lose overlay updates between read and write.
    return this.stateDb.raw.transaction(() => {
      const current = this.getThread(threadKey) ?? defaultOverlay();
      const applied = applyThreadReactionMutation(current.reactions, params.mutation, {
        maxReactions: params.maxReactions,
      });
      if (!applied.ok) {
        return {
          ok: false as const,
          code: applied.code,
          message: applied.message,
        };
      }
      if (!applied.changed) {
        return {
          ok: true as const,
          state: current.reactions ? current : { ...current, reactions: [] },
          previousReactions: applied.previousReactions,
          reactions: applied.reactions,
          changed: false,
          added: [],
          removed: [],
        };
      }
      const nextState: ThreadOverlayState = {
        ...current,
        reactions: applied.reactions,
      };
      this.putThread(threadKey, nextState);
      return {
        ok: true as const,
        state: nextState,
        previousReactions: applied.previousReactions,
        reactions: applied.reactions,
        changed: true,
        added: applied.added,
        removed: applied.removed,
      };
    }).immediate();
  }

  async setThreadReaction(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    emoji: string;
    present: boolean;
  }): Promise<ThreadOverlayState> {
    const result = await this.mutateThreadReactions({
      backend: params.backend,
      threadId: params.threadId,
      mutation: params.present
        ? { action: "add", emojis: [params.emoji] }
        : { action: "remove", emojis: [params.emoji] },
    });
    if (!result.ok) {
      throw new Error(result.message);
    }
    return result.state;
  }

  async readCodexArtifactCursor(
    threadId: string,
  ): Promise<{ v: 1; coveredTurnId: string; coveredAt: number } | undefined> {
    const row = this.stateDb.raw
      .prepare("SELECT covered_turn_id, covered_at FROM codex_artifact_cursors WHERE thread_id = ?")
      .get(threadId) as { covered_turn_id: string; covered_at: number } | undefined;
    if (!row || typeof row.covered_turn_id !== "string" || !row.covered_turn_id) {
      return undefined;
    }
    return {
      v: 1,
      coveredTurnId: row.covered_turn_id,
      coveredAt: row.covered_at,
    };
  }

  async setCodexArtifactCursor(
    threadId: string,
    cursor: { v: 1; coveredTurnId: string; coveredAt: number },
  ): Promise<boolean> {
    const existing = this.stateDb.raw
      .prepare("SELECT covered_turn_id FROM codex_artifact_cursors WHERE thread_id = ?")
      .get(threadId) as { covered_turn_id: string } | undefined;
    if (existing?.covered_turn_id === cursor.coveredTurnId) {
      return false;
    }
    this.stateDb.raw
      .prepare(
        "INSERT INTO codex_artifact_cursors (thread_id, covered_turn_id, covered_at) VALUES (?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET covered_turn_id = excluded.covered_turn_id, covered_at = excluded.covered_at",
      )
      .run(threadId, cursor.coveredTurnId, cursor.coveredAt);
    return true;
  }

  async clearCodexArtifactCursor(threadId: string): Promise<boolean> {
    const existing = this.stateDb.raw
      .prepare("SELECT 1 AS present FROM codex_artifact_cursors WHERE thread_id = ?")
      .get(threadId) as { present: number } | undefined;
    if (!existing) {
      return false;
    }
    this.stateDb.raw
      .prepare("DELETE FROM codex_artifact_cursors WHERE thread_id = ?")
      .run(threadId);
    return true;
  }

  /**
   * Sets or clears a thread's lock. Passing a lock replaces any earlier one,
   * so editing the note of a locked thread goes through here too. Returns the
   * state unchanged, without a write, when the thread is already unlocked.
   */
  async setThreadLock(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    lock: ThreadLock | undefined;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    if (!params.lock && !current.lock) {
      return current;
    }
    const { lock: _previousLock, ...rest } = current;
    const nextState: ThreadOverlayState = params.lock ? { ...rest, lock: params.lock } : rest;
    this.putThread(threadKey, nextState);
    return nextState;
  }

  /**
   * Sets or clears locks for multiple threads in one SQLite commit. Unchanged
   * rows are left untouched, so an all-no-op batch makes zero commits, and
   * equality is always re-checked against the fresh row inside the IMMEDIATE
   * transaction.
   */
  setThreadsLock(entries: readonly {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    lock: ThreadLock | undefined;
  }[]): Array<{ state: ThreadOverlayState; changed: boolean }> {
    if (!entries.length) return [];
    const isLockUnchanged = (
      currentLock: ThreadLock | undefined,
      nextLock: ThreadLock | undefined,
    ): boolean => (!nextLock && !currentLock)
      || (Boolean(nextLock && currentLock)
        && currentLock?.note === nextLock?.note
        && currentLock?.lockedAt === nextLock?.lockedAt
        && currentLock?.source === nextLock?.source
        && currentLock?.sourceInstanceId === nextLock?.sourceInstanceId
        && currentLock?.continuation?.handoffId === nextLock?.continuation?.handoffId);
    const prechecked = entries.map((entry) => {
      const threadKey = buildThreadIdentityKey(entry.backend, entry.threadId);
      const current = this.getThread(threadKey) ?? {
        backend: entry.backend,
        threadId: entry.threadId,
        executionMode: "default" as const,
        extraLinkedDirectories: [],
      };
      return { entry, threadKey, current, unchanged: isLockUnchanged(current.lock, entry.lock) };
    });
    if (prechecked.every((item) => item.unchanged)) {
      return prechecked.map(({ current }) => ({ state: current, changed: false }));
    }
    return this.stateDb.raw.transaction(() => prechecked.map(({ entry, threadKey }) => {
      const current = this.getThread(threadKey) ?? {
        backend: entry.backend,
        threadId: entry.threadId,
        executionMode: "default" as const,
        extraLinkedDirectories: [],
      };
      if (isLockUnchanged(current.lock, entry.lock)) {
        return { state: current, changed: false };
      }
      const { lock: _previousLock, ...rest } = current;
      const nextState: ThreadOverlayState = entry.lock ? { ...rest, lock: entry.lock } : rest;
      this.putThread(threadKey, nextState);
      return { state: nextState, changed: true };
    })).immediate();
  }

  /** The PR URLs attached to a thread, read synchronously for a merge check. */
  readThreadPullRequestUrls(params: { backend: AppServerBackendKind; threadId: string }): string[] {
    const [prs] = this.readNavigationPullRequests([params]);
    return prs!.flatMap((pr) => typeof pr?.url === "string" ? [pr.url] : []);
  }

  /** Ordered attachment lists for a page, without loading or migrating thread overlays. */
  readNavigationPullRequests(threads: readonly { backend: AppServerBackendKind; threadId: string }[]): PrSummary[][] {
    const statement = this.stateDb.raw.prepare(`
      SELECT CASE WHEN json_valid(payload) THEN json_extract(payload, '$.prs') END AS prs
      FROM threads WHERE thread_id = ?`);
    return threads.map(({ backend, threadId }) => {
      const key = encodeThreadIdentityKeyForStorage(buildThreadIdentityKey(backend, threadId));
      const row = statement.get(key) as { prs: string | null } | undefined;
      const prs = row?.prs ? JSON.parse(row.prs) as unknown : undefined;
      return Array.isArray(prs) ? prs as PrSummary[] : [];
    });
  }

  /**
   * Lists non-archived, non-tombstoned local threads that carry at least one
   * pull-request attachment, along with their snooze/settle state. Read-only.
   */
  listLocalThreadPullRequestAttachments(): LocalThreadPrAttachment[] {
    const inTransaction = this.stateDb.raw.inTransaction;
    const dataVersion = this.stateDb.raw.pragma("data_version", { simple: true }) as number;
    const threadChanges = sqliteThreadChangeVersion(this.stateDb.raw);
    if (
      !inTransaction
      && this.localThreadPrAttachmentsCache
      && this.localThreadPrAttachmentsCache.dataVersion === dataVersion
      && this.localThreadPrAttachmentsCache.threadChanges === threadChanges
    ) {
      return this.localThreadPrAttachmentsCache.rows;
    }
    const rows = this.stateDb.raw.prepare(`
      SELECT
        thread_id,
        snoozed_until,
        json_extract(payload, '$.backend') AS backend,
        json_extract(payload, '$.threadId') AS inner_thread_id,
        json_extract(payload, '$.customTitle') AS custom_title,
        json_extract(payload, '$.settledAt') AS settled_at,
        json_extract(payload, '$.lock.lockedAt') AS locked_at,
        json_extract(payload, '$.prs') AS prs
      FROM threads
      WHERE json_valid(payload)
        AND json_extract(payload, '$.prs') IS NOT NULL
        AND json_extract(payload, '$.prs') != '[]'
        AND json_extract(payload, '$.archivedAt') IS NULL
        AND json_extract(payload, '$.tombstonedAt') IS NULL
        AND json_type(payload, '$.archiveRetentionStartedAt') IS NULL
        AND json_type(payload, '$.archiveTombstonedAt') IS NULL
    `).all() as Array<{
      thread_id: string;
      snoozed_until: number | null;
      backend: string | null;
      inner_thread_id: string | null;
      custom_title: string | null;
      settled_at: number | null;
      locked_at: number | null;
      prs: string | null;
    }>;
    const results: LocalThreadPrAttachment[] = [];
    for (const row of rows) {
      let parsedPrs: unknown;
      try {
        parsedPrs = row.prs ? JSON.parse(row.prs) : undefined;
      } catch {
        continue;
      }
      if (!Array.isArray(parsedPrs) || parsedPrs.length === 0) continue;
      const parsedId = (!row.backend || !row.inner_thread_id)
        ? parseThreadIdentityKey(row.thread_id)
        : undefined;
      const backend = (row.backend ?? parsedId?.backend) as AppServerBackendKind | undefined;
      const threadId = row.inner_thread_id ?? parsedId?.threadId;
      if (!backend || !threadId) continue;
      results.push({
        backend,
        threadId,
        ...(typeof row.custom_title === "string" && row.custom_title.trim() ? { title: row.custom_title.trim() } : {}),
        ...(typeof row.snoozed_until === "number" && Number.isFinite(row.snoozed_until) ? { snoozedUntil: row.snoozed_until } : {}),
        ...(typeof row.settled_at === "number" && Number.isFinite(row.settled_at) ? { settledAt: row.settled_at } : {}),
        ...(typeof row.locked_at === "number" && Number.isFinite(row.locked_at) ? { lockedAt: row.locked_at } : {}),
        prs: parsedPrs as PrSummary[],
      });
    }
    if (!inTransaction) {
      this.localThreadPrAttachmentsCache = { dataVersion, threadChanges, rows: results };
    }
    return results;
  }

  /** Reuse the overlay snapshot and its invalidation for PR-scoped notice ownership. */
  readLocalThreadAttachmentsForPr(key: string): readonly LocalThreadPrAttachment[] {
    const rows = this.listLocalThreadPullRequestAttachments();
    const cache = this.localThreadPrAttachmentsCache;
    if (cache?.rows === rows && cache.byPr) return cache.byPr.get(key) ?? [];
    const byPr = new Map<string, LocalThreadPrAttachment[]>();
    for (const row of rows) {
      for (const pr of row.prs) {
        const prKey = buildPullRequestStatusKey(pr);
        const owners = byPr.get(prKey);
        if (owners) owners.push(row);
        else byPr.set(prKey, [row]);
      }
    }
    if (cache?.rows === rows) cache.byPr = byPr;
    return byPr.get(key) ?? [];
  }

  /**
   * Sums finalized USD pricing micros across one or more local threads from the
   * indexed `thread_pricing_summaries` table. Read-only.
   */
  readThreadsSpendUsd(threads: readonly { backend: AppServerBackendKind; threadId: string }[]): number {
    if (threads.length === 0) return 0;
    const db = this.stateDb.raw;
    const currentPrepare = Reflect.get(db, "prepare");
    if (this.threadSpendStatement?.prepare !== currentPrepare) {
      this.threadSpendStatement = {
        // Only its identity is kept, never called unbound.
        prepare: currentPrepare,
        statement: db.prepare(`
          SELECT COALESCE(SUM(total_cost_micros), 0) AS micros
          FROM thread_pricing_summaries
          WHERE backend = ? AND thread_id = ? AND currency = 'USD'
        `),
      };
    }
    const stmt = this.threadSpendStatement.statement;
    let totalMicros = 0;
    const seen = new Set<string>();
    for (const thread of threads) {
      const key = `${thread.backend}:${thread.threadId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const row = stmt.get(thread.backend, thread.threadId) as { micros: number | null } | undefined;
      if (row && typeof row.micros === "number" && Number.isFinite(row.micros)) {
        totalMicros += row.micros;
      }
    }
    return Math.round((totalMicros / 1_000_000) * 10_000) / 10_000;
  }

  /**
   * List-price micros of turns that started since `sinceMs`, oldest first, by
   * `backend:threadId`. Subagent usage rolls up to its parent thread. Each
   * usage line counts once, for its own thread when both are requested. A turn
   * belongs to the time it started, even when its usage arrives later.
   */
  readThreadsUsageSince(
    threads: readonly { backend: AppServerBackendKind; threadId: string }[], sinceMs: number,
  ): Map<string, { at: number; micros: number }[]> {
    const usage = new Map<string, { at: number; micros: number }[]>();
    const counted = new Set<string>();
    const columns = `SELECT line.usage_line_id AS id, line.total_cost_micros AS micros,
      COALESCE(turn.started_at, line.created_at) AS at FROM thread_usage_lines line`;
    const started = `LEFT JOIN thread_usage_turns turn ON turn.usage_turn_id = line.usage_turn_id`;
    const priced = `line.created_at >= ? AND line.status != 'superseded' AND line.price_status = 'priced'
      AND line.currency = 'USD' AND COALESCE(turn.started_at, line.created_at) >= ?`;
    const own = this.stateDb.raw.prepare(`${columns} INDEXED BY idx_thread_usage_lines_read_thread ${started}
      WHERE line.backend = ? AND line.thread_id = ? AND ${priced}`);
    const children = this.stateDb.raw.prepare(`${columns} INDEXED BY idx_thread_usage_lines_read_parent ${started}
      WHERE line.backend = ? AND line.parent_thread_id = ? AND ${priced}`);
    for (const statement of [own, children]) {
      for (const { backend, threadId } of threads) {
        const key = `${backend}:${threadId}`;
        for (const { id, at, micros } of statement.all(backend, threadId, sinceMs, sinceMs) as { id: string; at: number; micros: number }[]) {
          if (counted.has(id)) continue;
          counted.add(id);
          const turns = usage.get(key);
          if (turns) turns.push({ at, micros });
          else usage.set(key, [{ at, micros }]);
        }
      }
    }
    for (const turns of usage.values()) turns.sort((a, b) => a.at - b.at);
    return usage;
  }

  /**
   * Records the operator's disposition of this thread's tool-output incident.
   * `firstWarningAt` is written once and never moved forward, so the cost
   * window the notice reports stays anchored to the first warning even after
   * a restart drops the older accounting rows out of the live snapshot.
   */
  async setThreadToolIncidentNotice(params: {
    backend: ThreadOverlayState["backend"];
    dismissedAt?: number;
    dismissedSeverity?: "critical" | "warning";
    firstWarningAt?: number;
    mutedAt?: number;
    mutedSeverity?: "critical" | "warning";
    reset?: boolean;
    threadId: string;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const existing = current.toolIncidentNotice;
    const firstWarningAt = existing?.firstWarningAt
      ?? params.firstWarningAt;
    const nextNotice = params.reset
      ? (firstWarningAt !== undefined ? { firstWarningAt } : undefined)
      : {
          ...existing,
          ...(firstWarningAt !== undefined ? { firstWarningAt } : {}),
          ...(params.dismissedSeverity
            ? {
                dismissedSeverity: params.dismissedSeverity,
                dismissedAt: params.dismissedAt ?? Date.now(),
              }
            : {}),
          ...(params.mutedSeverity
            ? {
                mutedSeverity: params.mutedSeverity,
                mutedAt: params.mutedAt ?? Date.now(),
              }
            : {}),
        };
    const nextState: ThreadOverlayState = {
      ...current,
      ...(nextNotice ? { toolIncidentNotice: nextNotice } : {}),
    };
    if (!nextNotice) delete nextState.toolIncidentNotice;
    this.putThread(threadKey, nextState);
    return nextState;
  }

  /** Bounded local inbox read; unrelated overlay payloads never leave SQLite. */
  async listPendingThreadSpendAlerts(request: ListPendingThreadSpendAlertsRequest): Promise<ListPendingThreadSpendAlertsResponse> {
    const limit = request.limit ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw new Error("Spend alert page size must be between one and ten.");
    const rows = this.stateDb.raw.prepare(`SELECT
      COALESCE(json_extract(payload, '$.backend'), 'codex') AS backend,
      CASE WHEN length(CAST(json_extract(payload, '$.threadSpendAlertPending') AS BLOB)) <= 16384
        THEN json_extract(payload, '$.threadSpendAlertPending') END AS alert
      FROM threads WHERE CASE WHEN json_valid(payload) THEN json_type(payload, '$.threadSpendAlertPending') END = 'object'
      ORDER BY thread_id LIMIT ?`).all(limit + 1) as Array<{ backend: AppServerBackendKind; alert: string | null }>;
    const alerts = rows.slice(0, limit).map((row) => {
      if (row.alert === null) throw new Error("Pending spend alert exceeds its bounded payload budget.");
      return { backend: row.backend, alert: JSON.parse(row.alert) as ThreadSpendAlert };
    });
    return { alerts, hasMore: rows.length > limit };
  }

  /** Retains the threshold-crossing payload until a renderer receives it. */
  async setThreadSpendAlertPending(params: {
    alert: ThreadSpendAlert;
    backend: ThreadOverlayState["backend"];
    threadId: string;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    forgetThreadSpend(this.stateDb.raw, threadKey);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    if (
      current.threadSpendAlertedAt !== undefined
      || current.threadSpendAlertPending !== undefined
    ) {
      return current;
    }
    const nextState: ThreadOverlayState = {
      ...current,
      threadSpendAlertPending: params.alert,
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  /** Consumes only the pending alert the renderer confirms it received. */
  async acknowledgeThreadSpendAlert(params: {
    acknowledgedAt?: number;
    alertId: string;
    backend: ThreadOverlayState["backend"];
    threadId: string;
  }): Promise<boolean> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey);
    if (
      !current
      || current.threadSpendAlertPending?.alertId !== params.alertId
    ) {
      return false;
    }
    const nextState: ThreadOverlayState = {
      ...current,
      threadSpendAlertedAt: params.acknowledgedAt ?? Date.now(),
    };
    delete nextState.threadSpendAlertPending;
    this.putThread(threadKey, nextState);
    return true;
  }

  /**
   * Record that the operator has resolved this thread's environment-failure
   * prompt. `setupStatus: "failed"` and failed `actionRuns` entries are
   * permanent history and are deliberately left untouched — the transcript's
   * `codex-environment-setup-*` activity entry keeps showing the same output.
   * Only the prompt is dismissed.
   *
   * Writes once per thread: a second call with the runtime already
   * acknowledged returns false without touching sqlite, which is what keeps
   * the renderer's self-healing backfill from writing on every thread open.
   */
  async acknowledgeThreadEnvironmentFailure(params: {
    acknowledgedAt?: number;
    backend: ThreadOverlayState["backend"];
    threadId: string;
  }): Promise<boolean> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey);
    const runtime = current?.codexEnvironmentRuntime;
    if (!current || !runtime) {
      return false;
    }
    const acknowledgedAt = params.acknowledgedAt ?? Date.now();
    if (
      typeof runtime.setupFailureAcknowledgedAt === "number"
      && runtime.setupFailureAcknowledgedAt >= acknowledgedAt
    ) {
      return false;
    }
    this.putThread(threadKey, {
      ...current,
      codexEnvironmentRuntime: {
        ...runtime,
        setupFailureAcknowledgedAt: acknowledgedAt,
      },
    });
    return true;
  }

  async setThreadArchiveTombstone(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    archivedAt?: number;
    restoredAt?: number;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const nextState = withPlacementRevision(current, {
      ...current,
      archiveTombstonedAt: params.archivedAt,
      archiveRestoredAt: params.restoredAt ?? current.archiveRestoredAt,
      archiveRetentionStartedAt: params.restoredAt === undefined ? current.archiveRetentionStartedAt : undefined,
      // Archive clears Settle and Snooze, and a restored thread comes back active.
      settledAt: params.archivedAt !== undefined || params.restoredAt !== undefined ? undefined : current.settledAt,
      snoozedUntil: params.archivedAt !== undefined || params.restoredAt !== undefined ? undefined : current.snoozedUntil,
      snoozedAt: params.archivedAt !== undefined || params.restoredAt !== undefined ? undefined : current.snoozedAt,
    });
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async setThreadScheduledStart(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    scheduledStart?: ThreadOverlayState["scheduledStart"];
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const nextState: ThreadOverlayState = {
      ...current,
      scheduledStart: params.scheduledStart,
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  private readThreadPinRanks(): string[] {
    const ranks = this.stateDb.raw.prepare(
      `SELECT json_extract(payload, '$.pinnedRank') AS rank FROM threads
       WHERE json_type(payload, '$.pinnedRank') = 'text'
       UNION ALL
       SELECT json_extract(payload, '$.localPinnedRank') AS rank FROM remote_thread_pins
       WHERE revoked_at IS NULL AND json_type(payload, '$.localPinnedRank') = 'text'`,
    ).all() as Array<{ rank: string }>;
    return ranks.map((row) => row.rank);
  }

  async setThreadPin(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    pinned?: boolean;
    pinnedRank?: string | null;
    prepend?: boolean;
  }): Promise<ThreadOverlayState> {
    if (params.pinned !== undefined
      && (typeof params.pinned !== "boolean" || params.pinnedRank != null)) {
      throw new Error("Provide either pin intent or an explicit legacy rank.");
    }
    if (params.prepend && params.pinned !== true) {
      throw new Error("Prepending requires pin intent.");
    }
    return this.stateDb.raw.transaction(() => {
      const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
      const current = this.getThread(threadKey) ?? {
        backend: params.backend,
        threadId: params.threadId,
        executionMode: "default" as const,
        extraLinkedDirectories: [],
      };
      // Creation may race an explicit pin. Keep the rank the operator gave
      // the thread, and allocate against the live local and viewer ranks.
      if (params.prepend && current.pinnedRank) return current;
      const pinnedRank = params.pinned === undefined ? params.pinnedRank?.trim()
        : params.pinned ? current.pinnedRank ?? buildPrependPinRank(this.readThreadPinRanks()) : undefined;
      const nextState = withPlacementRevision(current, {
        ...current,
        pinnedRank: pinnedRank || undefined,
        // A pin and Settle never hold together: pinning un-settles.
        settledAt: pinnedRank ? undefined : current.settledAt,
      });
      this.putThread(threadKey, nextState);
      return nextState;
    }).immediate();
  }

  /**
   * Pins or unpins multiple threads in one SQLite commit. Rows already in the
   * requested pin state are untouched, so an all-no-op batch makes zero commits.
   */
  setThreadsPin(params: {
    threads: readonly { backend: ThreadOverlayState["backend"]; threadId: string }[];
    pinned: boolean;
  }): Array<{ state: ThreadOverlayState; changed: boolean }> {
    if (!params.threads.length) return [];
    const planned = params.threads.map((thread) => {
      const threadKey = buildThreadIdentityKey(thread.backend, thread.threadId);
      const current = this.getThread(threadKey) ?? {
        backend: thread.backend,
        threadId: thread.threadId,
        executionMode: "default" as const,
        extraLinkedDirectories: [],
      };
      const needsWrite = params.pinned ? !current.pinnedRank : Boolean(current.pinnedRank);
      return { thread, threadKey, current, needsWrite };
    });
    if (!planned.some((item) => item.needsWrite)) {
      return planned.map(({ current }) => ({ state: current, changed: false }));
    }
    return this.stateDb.raw.transaction(() => {
      // Read existing pin ranks once under the IMMEDIATE write lock and append
      // each newly allocated rank in memory to avoid O(N) full-table scans.
      const pinRanks = params.pinned ? this.readThreadPinRanks() : [];
      return planned.map(({ thread, threadKey }) => {
        const current = this.getThread(threadKey) ?? {
          backend: thread.backend,
          threadId: thread.threadId,
          executionMode: "default" as const,
          extraLinkedDirectories: [],
        };
        const needsWrite = params.pinned ? !current.pinnedRank : Boolean(current.pinnedRank);
        if (!needsWrite) {
          return { state: current, changed: false };
        }
        const pinnedRank = params.pinned
          ? buildPrependPinRank(pinRanks)
          : undefined;
        if (pinnedRank) pinRanks.push(pinnedRank);
        const nextState = withPlacementRevision(current, {
          ...current,
          pinnedRank: pinnedRank || undefined,
          // A pin and Settle never hold together: pinning un-settles.
          settledAt: pinnedRank ? undefined : current.settledAt,
        });
        this.putThread(threadKey, nextState);
        return { state: nextState, changed: true };
      });
    }).immediate();
  }

  /**
   * Settle or unsettle threads in one commit. Settle clears the pin and
   * marks the thread read: its watermark only moves forward, as bulk Mark
   * Read's does. Rows already in the asked state are left untouched, so a
   * repeat writes nothing. Returns the threads whose state changed, with
   * whether a pin was cleared.
   */
  setThreadsSettled(params: {
    threads: readonly { backend: ThreadOverlayState["backend"]; threadId: string; seenUpdatedAt?: number }[];
    settled: boolean;
    at: number;
    captureUndo?: boolean;
  }): Array<{ backend: ThreadOverlayState["backend"]; threadId: string; settledAt?: number; unpinned: boolean; undo?: ThreadPlacementChange }> {
    const changed = params.threads.filter((thread) => {
      const current = this.getThread(buildThreadIdentityKey(thread.backend, thread.threadId));
      return params.settled ? current?.settledAt === undefined : current?.settledAt !== undefined;
    });
    if (!changed.length) return [];
    return this.stateDb.raw.transaction(() => changed.flatMap((thread) => {
      const threadKey = buildThreadIdentityKey(thread.backend, thread.threadId);
      const current = this.getThread(threadKey) ?? {
        backend: thread.backend,
        threadId: thread.threadId,
        executionMode: "default" as const,
        extraLinkedDirectories: [],
      };
      if (params.settled ? current.settledAt !== undefined : current.settledAt === undefined) return [];
      const next = withPlacementRevision(current, params.settled ? {
        ...current,
        settledAt: params.at,
        pinnedRank: undefined,
        snoozedUntil: undefined,
        snoozedAt: undefined,
        lastSeenAt: params.at,
        lastSeenUpdatedAt: thread.seenUpdatedAt === undefined ? current.lastSeenUpdatedAt
          : Math.max(thread.seenUpdatedAt, current.lastSeenUpdatedAt ?? 0),
      } : { ...current, settledAt: undefined });
      this.putThread(threadKey, next);
      const ref = { backend: thread.backend, threadId: thread.threadId };
      return [{
        ...ref,
        ...(params.settled ? { settledAt: params.at } : {}),
        unpinned: params.settled && Boolean(current.pinnedRank),
        ...(params.captureUndo ? { undo: { ...ref, before: threadPlacement(current), after: threadPlacement(next) } } : {}),
      }];
    })).immediate();
  }

  /**
   * Snooze or unsnooze threads in one commit. Snooze keeps `pinnedRank` intact
   * so the thread restores its pinned slot when it wakes; it clears `settledAt`
   * if the thread was settled. Rows already in the asked state are skipped so
   * repeats make zero commits.
   */
  setThreadsSnoozed(params: {
    threads: readonly { backend: ThreadOverlayState["backend"]; threadId: string }[];
    snoozedUntil?: number;
    at: number;
    captureUndo?: boolean;
  }): Array<{
    backend: ThreadOverlayState["backend"];
    threadId: string;
    snoozedUntil?: number;
    snoozedAt?: number;
    unsettled: boolean;
    undo?: ThreadPlacementChange;
  }> {
    const snoozing = params.snoozedUntil !== undefined;
    const changed = params.threads.filter((thread) => {
      const current = this.getThread(buildThreadIdentityKey(thread.backend, thread.threadId));
      return snoozing
        ? current?.snoozedUntil !== params.snoozedUntil || current?.settledAt !== undefined
        : current?.snoozedUntil !== undefined || current?.snoozedAt !== undefined;
    });
    if (!changed.length) return [];
    return this.stateDb.raw.transaction(() => changed.flatMap((thread) => {
      const threadKey = buildThreadIdentityKey(thread.backend, thread.threadId);
      const current = this.getThread(threadKey) ?? {
        backend: thread.backend,
        threadId: thread.threadId,
        executionMode: "default" as const,
        extraLinkedDirectories: [],
      };
      if (snoozing
        ? current.snoozedUntil === params.snoozedUntil && current.settledAt === undefined
        : current.snoozedUntil === undefined && current.snoozedAt === undefined) {
        return [];
      }
      const next = withPlacementRevision(current, {
        ...current,
        snoozedUntil: params.snoozedUntil,
        snoozedAt: snoozing ? params.at : undefined,
        settledAt: snoozing ? undefined : current.settledAt,
      });
      this.putThread(threadKey, next);
      const ref = { backend: thread.backend, threadId: thread.threadId };
      return [{
        ...ref,
        ...(snoozing ? { snoozedUntil: next.snoozedUntil, snoozedAt: next.snoozedAt } : {}),
        unsettled: snoozing && current.settledAt !== undefined,
        ...(params.captureUndo ? { undo: { ...ref, before: threadPlacement(current), after: threadPlacement(next) } } : {}),
      }];
    })).immediate();
  }

  /** Compare at the write so another window's newer placement is never overwritten. */
  restoreThreadPlacements(changes: readonly ThreadPlacementChange[], now: number): ThreadPlacementChange[] {
    if (!changes.length) return [];
    return this.stateDb.raw.transaction(() => changes.flatMap((change) => {
      const { backend, threadId, before, after } = change;
      const key = buildThreadIdentityKey(backend, threadId);
      const current = this.getThread(key);
      if (!current || current.archiveTombstonedAt !== undefined
        || current.archiveRetentionStartedAt !== undefined
        || current.archiveRestoredAt !== after.archiveRestoredAt
        || current.placementRevision !== after.placementRevision
        || current.pinnedRank !== after.pinnedRank || current.settledAt !== after.settledAt
        || current.snoozedUntil !== after.snoozedUntil || current.snoozedAt !== after.snoozedAt) return [];
      const snoozed = before.snoozedUntil !== undefined && before.snoozedUntil > now;
      const sameRead = current.lastSeenAt === after.lastSeenAt && current.lastSeenUpdatedAt === after.lastSeenUpdatedAt;
      const next = {
        ...current,
        pinnedRank: before.pinnedRank,
        // A successful Undo returns to the preceding decision in this chain.
        // That keeps the preceding history entry usable after a genuine Undo.
        placementRevision: before.placementRevision,
        settledAt: before.settledAt,
        snoozedUntil: snoozed ? before.snoozedUntil : undefined,
        snoozedAt: snoozed ? before.snoozedAt : undefined,
        lastSeenAt: sameRead ? before.lastSeenAt : current.lastSeenAt,
        lastSeenUpdatedAt: sameRead ? before.lastSeenUpdatedAt : current.lastSeenUpdatedAt,
      };
      if (current.pinnedRank === next.pinnedRank && current.settledAt === next.settledAt
        && current.snoozedUntil === next.snoozedUntil && current.snoozedAt === next.snoozedAt
        && current.lastSeenAt === next.lastSeenAt && current.lastSeenUpdatedAt === next.lastSeenUpdatedAt) return [];
      this.putThread(key, next);
      return [{ backend, threadId, before: threadPlacement(current), after: threadPlacement(next) }];
    })).immediate();
  }

  async addRemoteThreadPin(params: WriteRemoteThreadPin): Promise<RemoteThreadPin> {
    return this.writeRemoteThreadPin(params);
  }

  /** Automatic mounts hydrate link-only pins and preserve completed mounts. */
  async addRemoteChildMountOnce(params: Omit<WriteRemoteThreadPin, "pinnedVia">): Promise<boolean> {
    return this.writeRemoteThreadPin({ ...params, pinnedVia: "child" }, true) !== undefined;
  }

  private writeRemoteThreadPin(params: WriteRemoteThreadPin): RemoteThreadPin;
  private writeRemoteThreadPin(params: WriteRemoteThreadPin, onlyIfMissing: true): RemoteThreadPin | undefined;
  private writeRemoteThreadPin(params: WriteRemoteThreadPin, onlyIfMissing = false): RemoteThreadPin | undefined {
    const instanceId = remotePinInstanceId(params.ref);
    const addedAt = params.addedAt ?? Date.now();
    const summary = params.summary ? stripFederationStamp(params.summary) : undefined;
    const updatedParents: Array<{ backend: ThreadOverlayState["backend"]; parentThreadId: string }> = [];
    const writtenStorageKeys: string[] = [];
    const previousThreadChanges = this.navigationOverlayCache && !this.stateDb.raw.inTransaction
      ? sqliteThreadChangeVersion(this.stateDb.raw)
      : undefined;
    const write = this.stateDb.raw.transaction(() => {
      const localInstanceId = params.localInstanceId?.trim() || undefined;
      const existingRow = onlyIfMissing || (localInstanceId && instanceId !== localInstanceId)
        ? (this.stateDb.raw
            .prepare(
              `SELECT payload, revoked_at FROM remote_thread_pins
               WHERE instance_id = ? AND backend = ? AND thread_id = ?`,
            )
            .get(instanceId, params.ref.backend, params.ref.threadId) as
            | { payload: string; revoked_at: number | null }
            | undefined)
        : undefined;
      const livePin = existingRow?.revoked_at === null ? existingRow : undefined;
      const existingPayload = livePin ? parseRemoteThreadPinPayload(livePin.payload) : undefined;
      const completingPin = onlyIfMissing && !!livePin;
      // A link may mount a placeholder before the automatic mount arrives.
      // Once hydrated, further deliveries leave the viewer's state intact.
      if (completingPin && (!summary || (existingPayload?.summary && typeof existingPayload.summary === "object"))) {
        return undefined;
      }
      const pinnedVia = completingPin ? existingPayload?.pinnedVia : params.pinnedVia;
      const localPinnedRank = completingPin ? existingPayload?.localPinnedRank : undefined;
      const payload = JSON.stringify({ instanceLabel: params.instanceLabel, summary, pinnedVia, localPinnedRank });
      this.stateDb.raw
        .prepare(
          `INSERT INTO remote_thread_pins(
             instance_id,
             backend,
             thread_id,
             added_at,
             payload
           ) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(instance_id, backend, thread_id) DO UPDATE SET
             payload = excluded.payload,
             -- Pinning is unambiguous intent that this row should be live.
             -- Leaving a tombstone in place would swallow the click: the pin
             -- succeeds in the db and never appears in the list. Restoring on
             -- reconnect is best-effort, so the invariant has to hold here too
             -- rather than depend on that hook having run.
             revoked_at = NULL`,
        )
        .run(instanceId, params.ref.backend, params.ref.threadId, addedAt, payload);
      if (!completingPin) {
        this.upsertRemoteThreadTarget({
          instanceId,
          instanceLabel: params.instanceLabel,
          backend: params.ref.backend,
          threadId: params.ref.threadId,
          observedAt: addedAt,
        });
      }
      if (localInstanceId && instanceId !== localInstanceId) {
        const resolveLocalParent = (
          candidate: Pick<
            NavigationThreadSummary,
            "archivedAt" | "codexNativeSubAgent" | "parentThreadBackend" | "parentThreadId" | "parentThreadInstanceId" | "source"
          > | undefined,
        ) => {
          const parentThreadId = candidate?.parentThreadId?.trim();
          if (
            !parentThreadId
            || candidate?.parentThreadInstanceId !== localInstanceId
            || candidate.archivedAt !== undefined
            || candidate.codexNativeSubAgent !== undefined
          ) {
            return undefined;
          }
          const backend = candidate.parentThreadBackend ?? candidate.source;
          return { backend, parentThreadId, key: buildThreadIdentityKey(backend, parentThreadId) };
        };
        const previousParent = resolveLocalParent(existingPayload?.summary);
        const nextParent = resolveLocalParent(summary);
        if (previousParent && previousParent.key !== nextParent?.key) {
          const previous = this.getThread(previousParent.key);
          if (previous?.subthreadOrder?.includes(params.ref.threadId)) {
            this.putThread(previousParent.key, {
              ...previous,
              subthreadOrder: previous.subthreadOrder.filter((id) => id !== params.ref.threadId),
            });
            writtenStorageKeys.push(encodeThreadIdentityKeyForStorage(previousParent.key));
            updatedParents.push({ backend: previousParent.backend, parentThreadId: previousParent.parentThreadId });
          }
        }
        if (nextParent && nextParent.key !== previousParent?.key) {
          const parent = this.getThread(nextParent.key);
          if (parent?.archiveTombstonedAt === undefined) {
            const currentOrder = parent?.subthreadOrder ?? [];
            if (currentOrder[0] !== params.ref.threadId) {
              const nextOrder = [
                params.ref.threadId,
                ...currentOrder.filter((id) => id !== params.ref.threadId),
              ];
              this.putThread(nextParent.key, {
                ...(parent ?? {
                  backend: nextParent.backend,
                  threadId: nextParent.parentThreadId,
                  executionMode: "default" as const,
                  extraLinkedDirectories: [],
                }),
                subthreadOrder: nextOrder,
              });
              writtenStorageKeys.push(encodeThreadIdentityKeyForStorage(nextParent.key));
              updatedParents.push({ backend: nextParent.backend, parentThreadId: nextParent.parentThreadId });
            }
          }
        }
      }
      const row = this.stateDb.raw
        .prepare(
          `SELECT added_at FROM remote_thread_pins
           WHERE instance_id = ? AND backend = ? AND thread_id = ?`,
        )
        .get(instanceId, params.ref.backend, params.ref.threadId) as
          | { added_at: number }
          | undefined;
      return {
        ref: params.ref,
        addedAt: row?.added_at ?? addedAt,
        instanceLabel: params.instanceLabel,
        ...(summary ? { summary } : {}),
        ...(pinnedVia ? { pinnedVia } : {}),
        ...(localPinnedRank ? { localPinnedRank } : {}),
      };
    });
    const pin = onlyIfMissing ? write.immediate() : write();
    this.evictNavigationOverlayCacheKeys(writtenStorageKeys, previousThreadChanges);
    for (const parent of updatedParents) {
      params.onLocalParentSubthreadOrderUpdated?.(parent);
    }
    return pin;
  }

  private upsertRemoteThreadTarget(params: {
    instanceId: RemoteThreadTarget["instanceId"];
    instanceLabel: string;
    backend: RemoteThreadTarget["backend"];
    threadId: string;
    observedAt?: number;
  }): { instanceId: string; backend: RemoteThreadTarget["backend"]; threadId: string } {
    const instanceId = params.instanceId.trim();
    const instanceLabel = params.instanceLabel.trim() || instanceId;
    const threadId = params.threadId.trim();
    if (!instanceId || !threadId) {
      throw new Error("Remote thread targets require instance and thread ids.");
    }
    const observedAt = params.observedAt ?? Date.now();
    this.stateDb.raw
      .prepare(
        `INSERT INTO remote_thread_targets(
           instance_id,
           backend,
           thread_id,
           instance_label,
           first_seen_at,
           last_seen_at
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(instance_id, backend, thread_id) DO UPDATE SET
           instance_label = excluded.instance_label,
           last_seen_at = MAX(remote_thread_targets.last_seen_at, excluded.last_seen_at)`,
      )
      .run(
        instanceId,
        params.backend,
        threadId,
        instanceLabel,
        observedAt,
        observedAt,
      );
    return { instanceId, backend: params.backend, threadId };
  }

  async rememberRemoteThreadTarget(params: {
    instanceId: RemoteThreadTarget["instanceId"];
    instanceLabel: string;
    backend: RemoteThreadTarget["backend"];
    threadId: string;
    observedAt?: number;
  }): Promise<RemoteThreadTarget> {
    const { instanceId, backend, threadId } = this.upsertRemoteThreadTarget(params);
    const row = this.stateDb.raw
      .prepare(
        `SELECT instance_id, backend, thread_id, instance_label,
                first_seen_at, last_seen_at
         FROM remote_thread_targets
         WHERE instance_id = ? AND backend = ? AND thread_id = ?`,
      )
      .get(instanceId, backend, threadId) as RemoteThreadTargetRow;
    return remoteThreadTargetFromRow(row);
  }

  /** A replayed launch receipt adds a route only if this exact owner is new. */
  async recordRemoteLaunchTargetOnce(params: Parameters<SqliteOverlayStore["rememberRemoteThreadTarget"]>[0]): Promise<void> {
    this.stateDb.raw.transaction(() => {
      const exists = this.stateDb.raw.prepare(
        `SELECT 1 FROM remote_thread_targets WHERE instance_id = ? AND backend = ? AND thread_id = ?`,
      ).get(params.instanceId.trim(), params.backend, params.threadId.trim());
      if (!exists) this.upsertRemoteThreadTarget(params);
    }).immediate();
  }

  async listRemoteThreadTargets(params: {
    backend: RemoteThreadTarget["backend"];
    threadId: string;
  }): Promise<RemoteThreadTarget[]> {
    const threadId = params.threadId.trim();
    if (!threadId) {
      return [];
    }
    const rows = this.stateDb.raw
      .prepare(
        `SELECT instance_id, backend, thread_id, instance_label,
                first_seen_at, last_seen_at
         FROM remote_thread_targets
         WHERE backend = ? AND thread_id = ?
         ORDER BY last_seen_at DESC, instance_id ASC`,
      )
      .all(params.backend, threadId) as RemoteThreadTargetRow[];
    return rows.map(remoteThreadTargetFromRow);
  }

  /**
   * Set or clear the VIEWER-owned rank for a pinned remote thread. Patches
   * the payload in place so the cached summary, label, and pinnedVia are
   * untouched; a missing pin row is a no-op (returns undefined rank).
   */
  async setRemoteThreadLocalPin(params: {
    ref: FederatedThreadRef;
    pinned?: boolean;
    pinnedRank?: string | null;
    expectedPinnedRank?: string | null;
  }): Promise<{ pinnedRank?: string; applied?: boolean }> {
    if (params.pinned !== undefined
      && (typeof params.pinned !== "boolean" || params.pinnedRank != null)) {
      throw new Error("Provide either pin intent or an explicit legacy rank.");
    }
    return this.stateDb.raw.transaction(() => {
      const instanceId = remotePinInstanceId(params.ref);
      const row = this.stateDb.raw
        .prepare(
          `SELECT payload FROM remote_thread_pins
           WHERE instance_id = ? AND backend = ? AND thread_id = ? AND revoked_at IS NULL`,
        )
        .get(instanceId, params.ref.backend, params.ref.threadId) as
          | { payload: string }
          | undefined;
      if (!row) {
        return params.expectedPinnedRank === undefined ? {} : { applied: false };
      }
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(row.payload) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      const currentRank = typeof parsed.localPinnedRank === "string" ? parsed.localPinnedRank : undefined;
      if (params.expectedPinnedRank !== undefined && (currentRank ?? null) !== params.expectedPinnedRank) {
        return { pinnedRank: currentRank, applied: false };
      }
      const pinnedRank = params.pinned === undefined ? params.pinnedRank?.trim() || undefined
        : params.pinned ? (typeof parsed.localPinnedRank === "string" && parsed.localPinnedRank
          ? parsed.localPinnedRank : buildPrependPinRank(this.readThreadPinRanks())) : undefined;
      if (pinnedRank === undefined) {
        delete parsed.localPinnedRank;
      } else {
        parsed.localPinnedRank = pinnedRank;
      }
      this.stateDb.raw
        .prepare(
          `UPDATE remote_thread_pins
           SET payload = ?
           WHERE instance_id = ? AND backend = ? AND thread_id = ?`,
        )
        .run(
          JSON.stringify(parsed),
          instanceId,
          params.ref.backend,
          params.ref.threadId,
        );
      const result = pinnedRank === undefined ? {} : { pinnedRank };
      return params.expectedPinnedRank === undefined ? result : { ...result, applied: true };
    })();
  }

  /**
   * Local threads' pin ranks (with sub-thread linkage), scanned from the
   * overlay payloads. Cheap one-shot read for pin-visibility decisions that
   * must not pay for a full navigation snapshot build.
   */
  async listPinnedThreadOverlayRanks(): Promise<
    Array<{ pinnedRank: string; parentThreadId?: string }>
  > {
    const rows = this.stateDb.raw
      .prepare("SELECT payload FROM threads")
      .all() as Array<{ payload: string }>;
    const ranks: Array<{ pinnedRank: string; parentThreadId?: string }> = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload) as {
          pinnedRank?: unknown;
          parentThreadId?: unknown;
        };
        if (typeof parsed.pinnedRank === "string" && parsed.pinnedRank) {
          ranks.push({
            pinnedRank: parsed.pinnedRank,
            ...(typeof parsed.parentThreadId === "string" && parsed.parentThreadId
              ? { parentThreadId: parsed.parentThreadId }
              : {}),
          });
        }
      } catch {
        // Malformed payloads never block a best-effort visibility check.
      }
    }
    return ranks;
  }

  /**
   * Whether a LIVE pin exists. A tombstoned row must answer false: callers
   * ask this to decide whether they still need to pin something, and a
   * hidden row cannot satisfy that. Counting one would, for instance, let
   * companion-parent pinning skip a parent that never renders, leaving its
   * child as a bare top-level row.
   */
  async hasRemoteThreadPin(params: { ref: FederatedThreadRef }): Promise<boolean> {
    const row = this.stateDb.raw
      .prepare(
        `SELECT 1 FROM remote_thread_pins
         WHERE instance_id = ? AND backend = ? AND thread_id = ?
           AND revoked_at IS NULL`,
      )
      .get(
        remotePinInstanceId(params.ref),
        params.ref.backend,
        params.ref.threadId,
      );
    return row !== undefined;
  }

  async readRemoteThreadPin(ref: FederatedThreadRef): Promise<RemoteThreadPin | undefined> {
    const row = this.stateDb.raw.prepare(
      `SELECT instance_id, backend, thread_id, added_at, payload, revoked_at, hex(mount_token) AS mount_token
       FROM remote_thread_pins WHERE instance_id = ? AND backend = ? AND thread_id = ? AND revoked_at IS NULL`,
    ).get(remotePinInstanceId(ref), ref.backend, ref.threadId) as RemoteThreadPinRow | undefined;
    return row && savedRemoteThreadPin(row, true);
  }

  async takeRemoteThreadPin(ref: FederatedThreadRef, mountToken: string): Promise<RemoteThreadPin | undefined> {
    const row = this.stateDb.raw.prepare(
      `DELETE FROM remote_thread_pins WHERE instance_id = ? AND backend = ? AND thread_id = ?
         AND revoked_at IS NULL AND mount_token = ?
       RETURNING instance_id, backend, thread_id, added_at, payload, revoked_at`,
    ).get(remotePinInstanceId(ref), ref.backend, ref.threadId, Buffer.from(mountToken, "hex")) as RemoteThreadPinRow | undefined;
    return row && savedRemoteThreadPin(row);
  }

  async restoreRemoteThreadPin(pin: RemoteThreadPin): Promise<boolean> {
    const identity = [remotePinInstanceId(pin.ref), pin.ref.backend, pin.ref.threadId];
    return this.stateDb.raw.transaction(() => {
      // A live replacement or a revoked row owns the key. A retry must
      // leave it intact and avoid even a no-op write statement.
      if (this.stateDb.raw.prepare(`SELECT 1 FROM remote_thread_pins
        WHERE instance_id = ? AND backend = ? AND thread_id = ?`).get(...identity)) return false;
      const payload = JSON.stringify({
        instanceLabel: pin.instanceLabel,
        summary: pin.summary ? stripFederationStamp(pin.summary) : undefined,
        pinnedVia: pin.pinnedVia,
        localPinnedRank: pin.localPinnedRank,
      });
      this.stateDb.raw.prepare(`INSERT INTO remote_thread_pins (instance_id, backend, thread_id, added_at, payload)
        VALUES (?, ?, ?, ?, ?)`).run(...identity, pin.addedAt, payload);
      return true;
    }).immediate();
  }

  async removeRemoteThreadPin(params: { ref: FederatedThreadRef; mountToken?: string }): Promise<boolean> {
    return this.deleteRemoteThreadPin(params.ref, params.mountToken);
  }

  /**
   * Delete multiple retired remote thread pins in a single SQLite commit and
   * return the mounts whose guarded deletion matched a live row.
   */
  async removeRemoteThreadPins<T extends { ref: FederatedThreadRef; mountToken?: string }>(
    mounts: readonly T[],
  ): Promise<T[]> {
    if (!mounts.length) return [];
    return this.stateDb.raw.transaction(() =>
      mounts.filter((mount) => this.deleteRemoteThreadPin(mount.ref, mount.mountToken)),
    ).immediate();
  }

  private deleteRemoteThreadPin(ref: FederatedThreadRef, mountToken?: string): boolean {
    const identity = [remotePinInstanceId(ref), ref.backend, ref.threadId];
    const result = mountToken === undefined
      ? this.stateDb.raw.prepare(`DELETE FROM remote_thread_pins
          WHERE instance_id = ? AND backend = ? AND thread_id = ?`).run(...identity)
      : this.stateDb.raw.prepare(`DELETE FROM remote_thread_pins
          WHERE instance_id = ? AND backend = ? AND thread_id = ?
            AND revoked_at IS NULL AND mount_token = ?`).run(...identity, Buffer.from(mountToken, "hex"));
    return result.changes > 0;
  }

  /**
   * Live pins, newest first. Tombstoned rows (owning instance revoked or
   * its gateway pairing forgotten) are excluded by default: we know they
   * are unreachable FOR CAUSE, so unlike a peer that is merely offline
   * they must not sit in the list dimming. Pass `includeRevoked` for
   * impact counts and restore bookkeeping.
   */
  async listRemoteThreadPins(options?: {
    includeRevoked?: boolean;
    includeMountTokens?: boolean;
  }): Promise<RemoteThreadPin[]> {
    // Two fully-written statements rather than one with an interpolated
    // WHERE: the SQL guard rejects assembled query text outright, and a
    // literal pair is what the rest of this file does.
    const rows = this.stateDb.raw
      .prepare(
        options?.includeRevoked
          ? `SELECT instance_id, backend, thread_id, added_at, payload, revoked_at, hex(mount_token) AS mount_token
             FROM remote_thread_pins
             ORDER BY added_at DESC`
          : `SELECT instance_id, backend, thread_id, added_at, payload, revoked_at, hex(mount_token) AS mount_token
             FROM remote_thread_pins
             WHERE revoked_at IS NULL
             ORDER BY added_at DESC`,
      )
      .all() as RemoteThreadPinRow[];
    return rows.map((row) => savedRemoteThreadPin(row, options?.includeMountTokens));
  }

  /** The compact viewer projection and its membership proof share one read snapshot. */
  readSubthreadOrderPeerPins(): { pins: RemoteThreadPin[]; fingerprint: string } {
    return this.stateDb.raw.transaction(() => ({
      pins: this.readRemotePinNavigationProjection().pins,
      fingerprint: this.readSubthreadPeerPinFingerprint(),
    }))();
  }

  private readSubthreadPeerPinFingerprint(): string {
    // Any saved direct mount can become relevant through live peer data, even
    // if its saved parent points elsewhere. Compare all direct identities and
    // the saved fields that affect membership and order, without hydrating rows.
    const hash = createHash("sha256");
    const rows = this.stateDb.raw.prepare(`
      WITH pins AS (
        SELECT instance_id, backend, thread_id, added_at, mount_token,
          CASE WHEN json_valid(payload) THEN payload ELSE '{}' END AS data
        FROM remote_thread_pins WHERE revoked_at IS NULL
      )
      SELECT instance_id, backend, thread_id, added_at, hex(mount_token),
        json_extract(data, '$.summary.parentThreadId') AS parent_id,
        json_extract(data, '$.summary.parentThreadBackend') AS parent_backend,
        json_extract(data, '$.summary.parentThreadInstanceId') AS parent_owner,
        json_extract(data, '$.summary.createdAt') AS created_at,
        json_extract(data, '$.summary.updatedAt') AS updated_at,
        json_extract(data, '$.summary.archivedAt') AS archived_at,
        json_type(data, '$.summary.codexNativeSubAgent') AS native_worker
      FROM pins ORDER BY instance_id, backend, thread_id
    `).raw().iterate();
    for (const row of rows) hash.update(JSON.stringify(row));
    return hash.digest("hex");
  }

  /** Viewer membership only: never materialize cached detail, FIFO, bindings or draft payloads. */
  async readRemoteThreadPinNavigationRows(): Promise<NavigationThreadSummary[]> {
    return this.readRemotePinNavigationProjection().rows;
  }

  /** Mounted pins from the same compact snapshot, with tokens for archive proofs. */
  async readMountedRemoteThreadPinNavigationRows(): Promise<RemoteThreadPin[]> {
    return this.readRemotePinNavigationProjection().pins;
  }

  private readRemotePinNavigationProjection(): RemotePinNavigationProjection {
    const version = this.stateDb.raw.inTransaction ? undefined : this.readNavigationSourceVersion();
    if (version && this.remotePinNavigationCache?.version === version
      && this.remotePinNavigationCache.expires > Date.now()) return this.remotePinNavigationCache.projection;
    const projection: RemotePinNavigationProjection = { rows: [], pins: [] };
    let retainedBytes = 2;
    const rows = this.stateDb.raw.prepare(`
      WITH pins AS (
        SELECT instance_id, backend, thread_id, added_at, mount_token,
          CASE WHEN json_valid(payload) THEN payload ELSE '{}' END AS data
        FROM remote_thread_pins WHERE revoked_at IS NULL
      ), projected AS (
      SELECT instance_id, backend, thread_id, added_at, mount_token,
        COALESCE(json_array_length(data, '$.summary.linkedDirectories'), 0) AS directory_count,
        json_object(
          'title', substr(COALESCE(json_extract(data, '$.summary.title'), thread_id), 1, 2048),
          'titleSource', COALESCE(json_extract(data, '$.summary.titleSource'), 'fallback'),
          'createdAt', json_extract(data, '$.summary.createdAt'),
          'updatedAt', json_extract(data, '$.summary.updatedAt'),
          'archivedAt', json_extract(data, '$.summary.archivedAt'),
          'threadStatus', json_extract(data, '$.summary.threadStatus'),
          'projectKey', json_extract(data, '$.summary.projectKey'),
          'gitBranch', json_extract(data, '$.summary.gitBranch'),
          'parentThreadId', json_extract(data, '$.summary.parentThreadId'),
          'parentThreadBackend', json_extract(data, '$.summary.parentThreadBackend'),
          'parentThreadInstanceId', json_extract(data, '$.summary.parentThreadInstanceId'),
          'subthreadsCollapsed', json_extract(data, '$.summary.subthreadsCollapsed'),
          'pinnedRank', json_extract(data, '$.localPinnedRank'),
          'inbox', json_object(
            'inInbox', json(CASE WHEN json_extract(data, '$.summary.inbox.inInbox') = 1 THEN 'true' ELSE 'false' END),
            'reason', json_extract(data, '$.summary.inbox.reason'),
            'lastSeenUpdatedAt', json_extract(data, '$.summary.inbox.lastSeenUpdatedAt')
          ),
          'linkedDirectories', json((SELECT json_group_array(json_object(
            'id', json_extract(value, '$.id'), 'kind', json_extract(value, '$.kind'),
            'label', json_extract(value, '$.label'), 'path', json_extract(value, '$.path'),
            'worktreePath', json_extract(value, '$.worktreePath')
          )) FROM json_each(data, '$.summary.linkedDirectories') WHERE json_array_length(data, '$.summary.linkedDirectories') <= 100)),
          'instanceLabel', substr(COALESCE(json_extract(data, '$.instanceLabel'), instance_id), 1, 512)
        ) AS compact
      FROM pins
      ) SELECT instance_id, backend, thread_id, added_at, hex(mount_token) AS mount_token, directory_count,
        CASE WHEN length(CAST(compact AS BLOB)) <= ? THEN compact END AS compact
      FROM projected ORDER BY added_at DESC
    `).iterate(NAVIGATION_QUERY_MAX_RESULT_BYTES) as Iterable<{ instance_id: string; backend: string; thread_id: string; added_at: number;
      mount_token: string; directory_count: number; compact: string | null }>;
    for (const row of rows) {
      if (row.directory_count > 100 || row.compact === null) {
        throw new Error("A pinned thread exceeds the navigation index row budget. Reduce its linked directories or cached metadata before refreshing.");
      }
      const parsed = JSON.parse(row.compact) as NavigationThreadSummary & { instanceLabel: string };
      const { instanceLabel, ...fields } = parsed;
      // SQLite JSON null represents an absent cached optional field. Do not
      // pass it to consumers that distinguish absence from an explicit value.
      const summary = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null)) as NavigationThreadSummary;
      const ref = buildFederatedThreadRef({ backend: row.backend as FederatedThreadRef["backend"],
        instanceId: row.instance_id, threadId: row.thread_id });
      const projected: NavigationThreadSummary = { ...summary, id: row.thread_id, source: ref.backend,
        federation: { ref, instanceLabel, peerStatus: "disconnected" } };
      const rowBytes = Buffer.byteLength(JSON.stringify(projected), "utf8");
      if (rowBytes > NAVIGATION_QUERY_MAX_RESULT_BYTES) {
        throw new Error("A pinned thread exceeds the navigation index row budget. Reduce its linked directories or cached metadata before refreshing.");
      }
      retainedBytes += rowBytes + (projection.rows.length ? 1 : 0);
      if (retainedBytes > 8 * 1024 * 1024) {
        throw new Error("Pinned navigation exceeds the 8 MiB viewer index budget. Remove unused pins before refreshing.");
      }
      projection.rows.push(projected);
      projection.pins.push({ ref, addedAt: row.added_at, mountToken: row.mount_token, instanceLabel,
        summary: projected, localPinnedRank: projected.pinnedRank });
    }
    if (version) this.remotePinNavigationCache = { version, expires: Date.now() + 1_000, projection };
    return projection;
  }

  async updateRemoteThreadPinSnapshots(
    entries: RemoteThreadPinSnapshotUpdate[],
    options?: { onlyMissing?: boolean },
  ): Promise<boolean> {
    return this.writeRemoteThreadPinSnapshots(entries, options);
  }

  private writeRemoteThreadPinSnapshots(
    entries: RemoteThreadPinSnapshotUpdate[],
    options?: { onlyMissing?: boolean },
  ): boolean {
    if (entries.length === 0) {
      return false;
    }
    const select = this.stateDb.raw.prepare(
      `SELECT payload, revoked_at FROM remote_thread_pins
       WHERE instance_id = ? AND backend = ? AND thread_id = ?`,
    );
    const update = this.stateDb.raw.prepare(
      `UPDATE remote_thread_pins
       SET payload = ?
       WHERE instance_id = ? AND backend = ? AND thread_id = ?`,
    );
    const changedPayload = (entry: typeof entries[number]): string | undefined => {
      // Patch, never replace: the payload also carries viewer-owned state
      // (localPinnedRank, pinnedVia) that a snapshot refresh must not wipe.
      const row = select.get(remotePinInstanceId(entry.ref), entry.ref.backend, entry.ref.threadId) as
        | { payload: string; revoked_at: number | null }
        | undefined;
      if (!row) return undefined;
      if (options?.onlyMissing && row.revoked_at !== null) return undefined;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(row.payload) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      // Exact owner reads can rescue link-only pins while the background
      // group refresh is unavailable. Never replace established snapshots.
      if (options?.onlyMissing && parsed.summary !== undefined && parsed.summary !== null) return undefined;
      const nextPayload = JSON.stringify({ ...parsed, instanceLabel: entry.instanceLabel,
        summary: stripFederationStamp(entry.summary) });
      return row.payload === nextPayload ? undefined : nextPayload;
    };
    // Navigation re-serves cached rows frequently. Skip even the transaction
    // when unchanged; re-read inside it to preserve concurrent viewer edits.
    if (!entries.some((entry) => changedPayload(entry) !== undefined)) return false;
    let changed = false;
    this.stateDb.raw.transaction(() => {
      for (const entry of entries) {
        const nextPayload = changedPayload(entry);
        if (nextPayload === undefined) {
          continue;
        }
        update.run(
          nextPayload,
          remotePinInstanceId(entry.ref),
          entry.ref.backend,
          entry.ref.threadId,
        );
        changed = true;
      }
    })();
    return changed;
  }

  /**
   * Permanently drop every pin owned by one instance. This is the operator
   * explicitly choosing "forget these threads" at revoke time — the
   * default path tombstones instead, because revoke-then-re-enroll to
   * repair a peer is common and losing the curated list would be hostile.
   * Returns the number of pins removed.
   */
  async removeRemoteThreadPinsForInstance(params: {
    instanceId: string;
  }): Promise<number> {
    const result = this.stateDb.raw
      .prepare("DELETE FROM remote_thread_pins WHERE instance_id = ?")
      .run(params.instanceId);
    return result.changes;
  }

  /**
   * Hide one instance's pins without discarding them. Already-tombstoned
   * rows keep their original timestamp so a second revoke does not restate
   * when the list was actually put away.
   */
  async tombstoneRemoteThreadPinsForInstance(params: {
    instanceId: string;
    revokedAt?: number;
  }): Promise<number> {
    const result = this.stateDb.raw
      .prepare(
        `UPDATE remote_thread_pins
         SET revoked_at = ?
         WHERE instance_id = ? AND revoked_at IS NULL`,
      )
      .run(params.revokedAt ?? Date.now(), params.instanceId);
    return result.changes;
  }

  /** Bring one instance's tombstoned pins back after a re-enrollment. */
  async restoreRemoteThreadPinsForInstance(params: {
    instanceId: string;
  }): Promise<number> {
    const result = this.stateDb.raw
      .prepare(
        `UPDATE remote_thread_pins
         SET revoked_at = NULL
         WHERE instance_id = ? AND revoked_at IS NOT NULL`,
      )
      .run(params.instanceId);
    return result.changes;
  }

  /**
   * Live vs tombstoned pin counts, keyed by instance. Drives the
   * keep-or-forget prompt, which must stay hidden when the operator has
   * nothing pinned from the affected instances — there would be nothing to
   * decide. One grouped read rather than a query per instance: the caller
   * needs several at once and an absent instance is simply a missing key.
   */
  async countRemoteThreadPinsByInstance(): Promise<
    Map<string, { live: number; revoked: number }>
  > {
    const rows = this.stateDb.raw
      .prepare(
        `SELECT
           instance_id,
           SUM(CASE WHEN revoked_at IS NULL THEN 1 ELSE 0 END) AS live,
           SUM(CASE WHEN revoked_at IS NULL THEN 0 ELSE 1 END) AS revoked
         FROM remote_thread_pins
         GROUP BY instance_id`,
      )
      .all() as Array<{
        instance_id: string;
        live: number | null;
        revoked: number | null;
      }>;
    return new Map(
      rows.map((row) => [
        row.instance_id,
        { live: row.live ?? 0, revoked: row.revoked ?? 0 },
      ]),
    );
  }

  async setThreadAgent(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    agent: NavigationLaunchpadAgent | null;
    now?: number;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const nextState: ThreadOverlayState = {
      ...current,
      agent: params.agent ? normalizeThreadAgent(params.agent, params.now) : undefined,
      queuedAgentChange: undefined,
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async setQueuedThreadAgentChange(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    change: ThreadOverlayState["queuedAgentChange"];
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend, threadId: params.threadId,
      executionMode: "default" as const, extraLinkedDirectories: [],
    };
    const nextState = { ...current, queuedAgentChange: params.change };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async setThreadTokenMiser(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    enabled: boolean | null;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const { tokenMiserEnabled: _cleared, ...rest } = current;
    const nextState: ThreadOverlayState = params.enabled === null
      ? rest
      : { ...current, tokenMiserEnabled: params.enabled };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  /** One commit per change; false clears the field. */
  async setThreadKeepCheckoutAwake(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    keepAwake: boolean;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const { keepCheckoutAwake: _cleared, ...rest } = current;
    const nextState: ThreadOverlayState = params.keepAwake ? { ...rest, keepCheckoutAwake: true } : rest;
    this.putThread(threadKey, nextState);
    return nextState;
  }

  readAgentReviewBudget(thread: OwnerThreadIdentity): AgentReviewBudget | undefined {
    return readAgentReviewBudget(this.stateDb, thread);
  }

  claimAgentReview(request: AgentReviewAdmission): AgentReviewRefusal | undefined {
    // A claim must survive an owner restart and be exclusive across instances
    // sharing this profile. Refusals commit no changes.
    return this.stateDb.raw.transaction(() => {
      const next = claimAgentReviewBudget(this.readAgentReviewBudget(request), request);
      if (typeof next === "string") return next;
      this.stateDb.setMeta(agentReviewBudgetKey(request), JSON.stringify(next));
      return undefined;
    }).immediate();
  }

  rearmAgentReviews(thread: OwnerThreadIdentity, operatorInput: OperatorReviewInput): void {
    // Most operator turns have no review attempts to clear, so avoid taking
    // the write lock unless a reset would change the persisted budget.
    if (!rearmAgentReviewBudget(this.readAgentReviewBudget(thread), operatorInput)) return;
    this.stateDb.raw.transaction(() => {
      const next = rearmAgentReviewBudget(this.readAgentReviewBudget(thread), operatorInput);
      if (next) this.stateDb.setMeta(agentReviewBudgetKey(thread), JSON.stringify(next));
    }).immediate();
  }

  recordAgentReviewRepair(
    thread: OwnerThreadIdentity, turnId?: string, pullRequestKeys?: readonly string[], canonicalizePrKey?: (key: string) => string,
  ): void {
    recordSqliteReviewRepair(this.stateDb, thread, turnId, pullRequestKeys, canonicalizePrKey);
  }

  claimMonitorJobSuggestion(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    turnId: string;
  }): boolean {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    if (this.getThread(threadKey)?.monitorJobSuggestionTurnId === params.turnId) return false;
    // Recheck under the write lock so reconnecting instances cannot both claim.
    return this.stateDb.raw.transaction(() => {
      const current = this.getThread(threadKey) ?? {
        backend: params.backend,
        threadId: params.threadId,
        executionMode: "default" as const,
        extraLinkedDirectories: [],
      };
      if (current.monitorJobSuggestionTurnId === params.turnId) return false;
      this.putThread(threadKey, { ...current, monitorJobSuggestionTurnId: params.turnId });
      return true;
    }).immediate();
  }

  async setThreadMonitorJobSuggestions(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    enabled: boolean | null;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const { monitorJobSuggestionsEnabled: _cleared, ...rest } = current;
    const nextState: ThreadOverlayState = params.enabled === null
      ? rest
      : { ...current, monitorJobSuggestionsEnabled: params.enabled };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  setThreadJobMonitorCreation(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    enabled: boolean;
  }): void {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    this.stateDb.raw.transaction(() => {
      const current: ThreadOverlayState = this.getThread(threadKey) ?? {
        backend: params.backend,
        threadId: params.threadId,
        executionMode: "default",
        extraLinkedDirectories: [],
      };
      if ((current.jobMonitorCreationEnabled !== false) !== params.enabled) {
        const { jobMonitorCreationEnabled: _cleared, ...rest } = current;
        this.putThread(threadKey, params.enabled ? rest : { ...rest, jobMonitorCreationEnabled: false });
      }
    }).immediate();
  }

  async setThreadHandoffOrigin(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    handoffOrigin: ThreadOverlayState["handoffOrigin"] | null;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const nextState: ThreadOverlayState = {
      ...current,
      handoffOrigin: params.handoffOrigin ?? undefined,
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  /**
   * Record that this thread was created by forking `forkSourceThreadId`, and/or
   * flip the one-time `forkBaselineCaptured` guard once the fork-point
   * inherited-usage line has been persisted. Pricing reads `forkSourceThreadId`
   * as the authoritative "this thread inherited a copied-in history" signal so
   * the fork-point context is never re-billed on the fork. See
   * `ThreadOverlayState.forkSourceThreadId`.
   */
  async setThreadForkOrigin(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    forkSourceThreadId?: string;
    forkBaselineCaptured?: boolean;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const forkSourceThreadId =
      params.forkSourceThreadId?.trim() || current.forkSourceThreadId;
    const nextState: ThreadOverlayState = {
      ...current,
      ...(forkSourceThreadId ? { forkSourceThreadId } : {}),
      ...(params.forkBaselineCaptured !== undefined
        ? { forkBaselineCaptured: params.forkBaselineCaptured }
        : {}),
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  /**
   * Reorder pinned threads globally across backends. `threadKeys` is the
   * complete pinned order (thread identity keys); ranks are assigned by global
   * index so Codex and ACP pins interleave in any order. Unparseable keys are
   * skipped without consuming a rank.
   */
  async reorderThreadPins(params: {
    threadKeys?: string[];
    move?: NavigationRelativePinMove;
    /**
     * Keys owned by remote thread pins: their rank writes patch the
     * remote_thread_pins payload (viewer-owned) instead of the local thread
     * overlay, inside the same transaction so a mixed reorder is atomic.
     */
    remoteRefsByKey?: Record<string, FederatedThreadRef>;
  }): Promise<Record<string, string>> {
    if (Boolean(params.move) === Boolean(params.threadKeys)) {
      throw new Error("Provide either a complete pin order or one relative move.");
    }
    const pinnedRanks: Record<string, string> = {};
    const remoteRefsByKey = { ...params.remoteRefsByKey };
    const selectRemote = this.stateDb.raw.prepare(
      `SELECT payload FROM remote_thread_pins
       WHERE instance_id = ? AND backend = ? AND thread_id = ?`,
    );
    const updateRemote = this.stateDb.raw.prepare(
      `UPDATE remote_thread_pins
       SET payload = ?
       WHERE instance_id = ? AND backend = ? AND thread_id = ?`,
    );
    const write = this.stateDb.raw.transaction(() => {
      let moveRanks: Record<string, string> | undefined;
      if (params.move) {
        const localPins = this.stateDb.raw.prepare(
          `SELECT json_extract(payload, '$.backend') AS backend,
                  json_extract(payload, '$.threadId') AS threadId,
                  json_extract(payload, '$.pinnedRank') AS rank
           FROM threads WHERE json_extract(payload, '$.pinnedRank') IS NOT NULL`,
        ).all() as Array<{ backend: AppServerBackendKind; threadId: string; rank: string }>;
        const remotePins = this.stateDb.raw.prepare(
          `SELECT instance_id, backend, thread_id,
                  json_extract(payload, '$.localPinnedRank') AS rank
           FROM remote_thread_pins WHERE revoked_at IS NULL
             AND json_extract(payload, '$.localPinnedRank') IS NOT NULL`,
        ).all() as Array<{ instance_id: string; backend: AppServerBackendKind; thread_id: string; rank: string }>;
        const pins = localPins.map((pin) => ({ key: buildThreadIdentityKey(pin.backend, pin.threadId), rank: pin.rank }));
        for (const pin of remotePins) {
          const ref = buildFederatedThreadRef({ backend: pin.backend, instanceId: pin.instance_id, threadId: pin.thread_id });
          const key = federatedThreadIdentityKey(ref);
          remoteRefsByKey[key] = ref;
          pins.push({ key, rank: pin.rank });
        }
        moveRanks = relativePinRanks(pins, params.move);
      }
      let rankIndex = 0;
      for (const threadKey of moveRanks ? Object.keys(moveRanks) : params.threadKeys ?? []) {
        const remoteRef = remoteRefsByKey[threadKey];
        if (remoteRef) {
          const instanceId = remotePinInstanceId(remoteRef);
          const row = selectRemote.get(
            instanceId,
            remoteRef.backend,
            remoteRef.threadId,
          ) as { payload: string } | undefined;
          if (!row) {
            continue;
          }
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.payload) as Record<string, unknown>;
          } catch {
            parsed = {};
          }
          rankIndex += 1;
          const pinnedRank = moveRanks?.[threadKey] ?? String(rankIndex * 1024);
          pinnedRanks[threadKey] = pinnedRank;
          parsed.localPinnedRank = pinnedRank;
          updateRemote.run(
            JSON.stringify(parsed),
            instanceId,
            remoteRef.backend,
            remoteRef.threadId,
          );
          continue;
        }
        const parts = parseThreadIdentityKey(threadKey);
        if (!parts) {
          continue;
        }
        const current = this.getThread(threadKey) ?? {
          backend: parts.backend,
          threadId: parts.threadId,
          executionMode: "default" as const,
          extraLinkedDirectories: [],
        };
        rankIndex += 1;
        const pinnedRank = moveRanks?.[threadKey] ?? String(rankIndex * 1024);
        pinnedRanks[threadKey] = pinnedRank;
        this.putThread(threadKey, withPlacementRevision(current, {
          ...current,
          pinnedRank,
        }));
      }
    });
    write();
    return params.move
      ? (pinnedRanks[params.move.key] ? { [params.move.key]: pinnedRanks[params.move.key]! } : {})
      : pinnedRanks;
  }

  async setThreadParent(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    parentThreadId?: string | null;
    parentThreadBackend?: ThreadOverlayState["backend"] | null;
    parentThreadInstanceId?: string | null;
    expectedParent?: { threadId: string; backend: ThreadOverlayState["backend"]; instanceId?: string } | null;
  }): Promise<ThreadOverlayState> {
    return this.setThreadParentState(params);
  }

  private setThreadParentState(params: Parameters<SqliteOverlayStore["setThreadParent"]>[0]): ThreadOverlayState {
    if (
      params.parentThreadId === params.threadId
      && (!params.parentThreadBackend || params.parentThreadBackend === params.backend)
    ) {
      throw new Error("A thread cannot be its own parent.");
    }
    const writtenStorageKeys: string[] = [];
    const previousThreadChanges = this.navigationOverlayCache && !this.stateDb.raw.inTransaction
      ? sqliteThreadChangeVersion(this.stateDb.raw)
      : undefined;
    const saved = this.stateDb.raw.transaction(() => {
      const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
      const current = this.getThread(threadKey) ?? {
        backend: params.backend,
        threadId: params.threadId,
        executionMode: "default" as const,
        extraLinkedDirectories: [],
      };
      if (params.expectedParent !== undefined) {
        const expected = params.expectedParent;
        if (expected === null ? Boolean(current.parentThreadId)
          : current.parentThreadId !== expected.threadId
            || (current.parentThreadBackend ?? params.backend) !== expected.backend
            || current.parentThreadInstanceId !== expected.instanceId) {
          throw new Error("Thread parent changed. Refresh the group before changing its relationship.");
        }
      }
      const parentThreadId = params.parentThreadId?.trim();
      const parentThreadBackend = parentThreadId
        ? params.parentThreadBackend ?? params.backend
        : undefined;
      const parentThreadInstanceId = parentThreadId
        ? params.parentThreadInstanceId?.trim() || undefined
        : undefined;
      if (parentThreadId && !parentThreadInstanceId) {
        this.assertParentIsNotDescendant(params.threadId, threadKey, buildThreadIdentityKey(parentThreadBackend!, parentThreadId));
      }
      const nextState = withPlacementRevision(current, {
        ...current,
        parentThreadId: parentThreadId || undefined,
        parentThreadBackend,
        parentThreadInstanceId,
        pinnedRank: parentThreadId ? undefined : current.pinnedRank,
      });
      this.putThread(threadKey, nextState);
      writtenStorageKeys.push(encodeThreadIdentityKeyForStorage(threadKey));
      // A move leaves no stale rank behind in the group the thread left.
      const previousParentId = current.parentThreadId?.trim();
      const previousKey = previousParentId && !current.parentThreadInstanceId
        ? buildThreadIdentityKey(current.parentThreadBackend ?? params.backend, previousParentId)
        : undefined;
      const nextKey = parentThreadId && !parentThreadInstanceId
        ? buildThreadIdentityKey(parentThreadBackend!, parentThreadId)
        : undefined;
      if (previousKey && previousKey !== nextKey) {
        const previous = this.getThread(previousKey);
        if (previous?.subthreadOrder?.includes(params.threadId)) {
          this.putThread(previousKey, {
            ...previous,
            subthreadOrder: previous.subthreadOrder.filter((id) => id !== params.threadId),
          });
          writtenStorageKeys.push(encodeThreadIdentityKeyForStorage(previousKey));
        }
      }
      if (nextKey && previousKey !== nextKey) {
        const parent = this.getThread(nextKey) ?? {
          backend: parentThreadBackend!,
          threadId: parentThreadId!,
          executionMode: "default" as const,
          extraLinkedDirectories: [],
        };
        // Linking a child again keeps the place it already has. A newly linked
        // child lands at the top of the parent's child list, matching newest-first
        // creation order and starting-row placement.
        if (!parent.subthreadOrder?.includes(params.threadId)) {
          this.putThread(nextKey, {
            ...parent,
            subthreadOrder: [params.threadId, ...(parent.subthreadOrder ?? [])],
          });
          writtenStorageKeys.push(encodeThreadIdentityKeyForStorage(nextKey));
        }
      }
      return nextState;
    })();
    this.evictNavigationOverlayCacheKeys(writtenStorageKeys, previousThreadChanges);
    return saved;
  }

  async updateSubthreadOrder(params: Parameters<SqliteOverlayStore["commitSubthreadOrder"]>[0]): Promise<string[]> {
    return this.commitSubthreadOrder(params);
  }

  /** The reorder must commit in the same JS turn that selected its live peer rows. */
  commitSubthreadOrder(params: {
    backend: ThreadOverlayState["backend"];
    parentThreadId: string;
    threadIds?: string[];
    /** Durable relationships read before awaiting provider membership. */
    groupFingerprint?: string;
    observedLocalKeys?: ReadonlySet<string>;
    peerPins?: {
      fingerprint: string;
      archived: Array<{ ref: FederatedThreadRef; mountToken: string }>;
      refreshed: RemoteThreadPinSnapshotUpdate[];
      acknowledgeArchiveDeletion?: (mount: { ref: FederatedThreadRef; mountToken: string }) => void;
    };
    insertAfter?: { threadId: string; sourceThreadId: string };
    move?: NavigationRelativeChildMove;
    /**
     * The owner's live children. Each carries its own provider: a child can
     * run on another provider than its parent. Absent `backend` means the
     * parent's. `ownerInstanceId` marks a peer's thread, whose link lives on
     * that peer: the caller listed it from this machine's pin, so it has no
     * overlay row here to check.
     */
    children?: {
      backend?: ThreadOverlayState["backend"];
      id: string;
      createdAt?: number;
      ownerInstanceId?: string;
    }[];
  }): string[] {
    const apply = this.stateDb.raw.transaction(() => {
      const group = params.groupFingerprint === undefined ? undefined
        : this.readSubthreadGroup(params.backend, params.parentThreadId);
      if (group && group.fingerprint !== params.groupFingerprint) {
        throw new Error("The owning group changed while discovering its children. Try the move again.");
      }
      const parentKey = buildThreadIdentityKey(params.backend, params.parentThreadId);
      // Resolve a child id to its own provider's overlay row. Ids are unique
      // per provider only, so an id two providers share is refused rather
      // than guessed. An unlisted id (a just-created child the owner's index
      // has not read yet) falls back to the parent's provider.
      const owners = new Map<string, NonNullable<typeof params.children>>();
      for (const entry of params.children ?? []) {
        const list = owners.get(entry.id);
        if (list) list.push(entry);
        else owners.set(entry.id, [entry]);
      }
      const ownersOf = (id: string) => owners.get(id) ?? [];
      const childKey = (id: string, listed: boolean): string | undefined => {
        const owners = ownersOf(id);
        if (owners.length > 1 || (listed && owners.length === 0)) return undefined;
        return buildThreadIdentityKey(owners[0]?.backend ?? params.backend, id);
      };
      const isPeerChild = (id: string): boolean => {
        const owners = ownersOf(id);
        return owners.length === 1 && Boolean(owners[0]!.ownerInstanceId);
      };
      const parent = this.getThread(parentKey) ?? {
        backend: params.backend,
        threadId: params.parentThreadId,
        executionMode: "default" as const,
        extraLinkedDirectories: [],
      };
      // A concurrent insert can add a manual rank for a freshly linked child
      // before the provider lists it. Keep that hint without admitting the
      // unlisted identity as a move operand.
      const orderChildren = params.children && group && params.observedLocalKeys
        ? [...params.children, ...this.rankedUnlistedSubthreads(params, group, params.observedLocalKeys,
          new Set((parent.subthreadOrder ?? []).filter((id) => !owners.has(id))))]
        : params.children;
      let requestedOrder = params.threadIds;
      if (params.move) {
        const { threadId, anchorThreadId, placement } = params.move;
        if (params.threadIds || params.insertAfter || !orderChildren || !threadId || !anchorThreadId
          || threadId === anchorThreadId || (placement !== "before" && placement !== "after")
          || parent.archiveTombstonedAt !== undefined) {
          throw new Error("A relative child move requires distinct live children and an owner order.");
        }
        for (const id of [threadId, anchorThreadId]) {
          if (isPeerChild(id)) continue;
          const key = childKey(id, true);
          const child = key ? this.getThread(key) : undefined;
          if (!child || child.archiveTombstonedAt !== undefined || child.parentThreadId !== params.parentThreadId
            || !this.namesSubthreadParentBackend(child, params.backend, Boolean(params.children))
            || child.parentThreadInstanceId) {
            throw new Error("The owning instance no longer places that child in this group.");
          }
        }
        // Re-read manual ranks inside the write transaction, then retain every
        // live owner child, including siblings absent from the viewer's pages.
        requestedOrder = sortSubthreadSummaries(parent, orderChildren).map((child) => child.id)
          .filter((id) => id !== threadId);
        const anchor = requestedOrder.indexOf(anchorThreadId);
        requestedOrder.splice(anchor + Number(placement === "after"), 0, threadId);
      }
      if (params.insertAfter) {
        if (params.threadIds !== undefined || !params.insertAfter.threadId || !params.insertAfter.sourceThreadId) {
          throw new Error("A relative child move requires exactly one source and child identity.");
        }
        const { threadId, sourceThreadId } = params.insertAfter;
        for (const id of [threadId, sourceThreadId]) {
          if ((id === params.parentThreadId && id === sourceThreadId) || isPeerChild(id)) continue;
          const key = childKey(id, false);
          // A just-created child is often missing from the owner's listing,
          // and it may run on another provider than its parent. Its own link
          // names both, so find it by that.
          const unlisted = !owners.has(id);
          const child = (unlisted ? this.findLinkedSubthread(id, params.parentThreadId, params.backend) : undefined)
            ?? (key ? this.getThread(key) : undefined);
          if (!child || child.archiveTombstonedAt !== undefined || child.parentThreadId !== params.parentThreadId
            || !this.namesSubthreadParentBackend(child, params.backend, Boolean(params.children))
            || child.parentThreadInstanceId) {
            throw new Error("The owning instance no longer places that child in this group.");
          }
        }
        if (parent.archiveTombstonedAt !== undefined || threadId === params.parentThreadId || threadId === sourceThreadId) {
          throw new Error("The relative child move targets an invalid group identity.");
        }
        const ownerOrder = orderChildren
          ? sortSubthreadSummaries(parent, orderChildren).map((child) => child.id)
          : parent.subthreadOrder ?? [];
        requestedOrder = insertSubthreadIdAfter(ownerOrder, sourceThreadId, threadId);
      }
      if (!requestedOrder) throw new Error("A child order or relative insertion is required.");
      const seen = new Set<string>();
      const threadIds = requestedOrder.filter((threadId) => {
        if (seen.has(threadId)) return false;
        seen.add(threadId);
        return threadId !== params.parentThreadId;
      });
      if (JSON.stringify(threadIds) !== JSON.stringify(parent.subthreadOrder ?? [])) {
        this.putThread(parentKey, { ...parent, subthreadOrder: threadIds });
      }
      return threadIds;
    });
    const pins = params.peerPins;
    if (!pins) return params.groupFingerprint === undefined ? apply() : apply.immediate();
    const result = this.stateDb.raw.transaction(() => {
      if (pins.fingerprint !== this.readSubthreadPeerPinFingerprint()) {
        throw new Error("The mounted peer threads changed while discovering children. Try the move again.");
      }
      const deleted = pins.archived.filter(({ ref, mountToken }) => this.deleteRemoteThreadPin(ref, mountToken));
      this.writeRemoteThreadPinSnapshots(pins.refreshed);
      // Pin refresh remains useful when live peer data rules out the move.
      // Only the rank write rolls back on that rejection.
      try { return { threadIds: apply(), deleted }; }
      catch (error) { return { error, deleted }; }
    }).immediate();
    // A nested transaction only released a savepoint. Keep its proofs until
    // the enclosing commit makes the removals visible to the viewer.
    if (!this.stateDb.raw.inTransaction) {
      for (const mount of result.deleted) pins.acknowledgeArchiveDeletion?.(mount);
    }
    if ("error" in result) throw result.error;
    return result.threadIds;
  }

  /** Sparse provider candidates and durable facts for validating a relative reorder. */
  readSubthreadGroup(backend: AppServerBackendKind, parentThreadId: string) {
    this.subthreadGroup ??= prepareSubthreadGroup(this.stateDb.raw);
    const group = this.subthreadGroup.read(backend, parentThreadId);
    const keys = [...group.scopes].flatMap(([scope, ids]) =>
      [...ids].map((id) => buildThreadIdentityKey(scope, id)));
    const managed = this.readManagedSubAgentThreadKeysForOwners(keys);
    const overlays = new Map(group.rows.flatMap((row) => {
      if (typeof row.storageKey !== "string") return [];
      const key = normalizeThreadIdentityKey(row.storageKey);
      return key && encodeThreadIdentityKeyForStorage(key) === row.storageKey ? [[key, row] as const] : [];
    }));
    return { scopes: group.scopes, overlays, managed, fingerprint: JSON.stringify([group.fingerprint, [...managed].sort()]) };
  }

  private rankedUnlistedSubthreads(
    target: { backend: AppServerBackendKind; parentThreadId: string },
    group: ReturnType<SqliteOverlayStore["readSubthreadGroup"]>,
    observedKeys: ReadonlySet<string>,
    missingRanks: ReadonlySet<string>,
  ): Array<{ id: string }> {
    if (!missingRanks.size) return [];
    const matches = new Map<string, number>();
    for (const [key, row] of group.overlays) {
      const identity = parseThreadIdentityKey(key);
      if (!identity || !missingRanks.has(identity.threadId) || observedKeys.has(key) || group.managed.has(key)
        || row.parentThreadId !== target.parentThreadId || row.parentThreadInstanceId
        || row.tombstoned !== null || row.archived !== null
        || (row.parentThreadBackend ?? identity.backend) !== target.backend) continue;
      matches.set(identity.threadId, (matches.get(identity.threadId) ?? 0) + 1);
    }
    return [...matches].flatMap(([id, count]) => count === 1 ? [{ id }] : []);
  }

  private findLinkedSubthread(
    threadId: string,
    parentThreadId: string,
    parentBackend: ThreadOverlayState["backend"],
  ): ThreadOverlayState | undefined {
    this.subthreadGroup ??= prepareSubthreadGroup(this.stateDb.raw);
    const payload = this.subthreadGroup.linkedChild(threadId, parentThreadId, parentBackend);
    return payload === undefined
      ? undefined
      : normalizeThreadOverlayState(JSON.parse(payload) as ThreadOverlayState);
  }

  /**
   * A child names its parent's provider explicitly, or (a legacy link) only
   * the parent id. The owner's child list already resolved a legacy link the
   * way the sidebar does, so it is trusted when present.
   */
  private namesSubthreadParentBackend(
    child: ThreadOverlayState,
    parentBackend: ThreadOverlayState["backend"],
    ownerResolvedMembership: boolean,
  ): boolean {
    if (child.parentThreadBackend) return child.parentThreadBackend === parentBackend;
    return ownerResolvedMembership || child.backend === parentBackend;
  }

  /**
   * Refuse a link that would close a loop. Each lens walks a row up to its
   * oldest ancestor, and in a loop every member names another as its root,
   * so the whole group drops out of every list. The walk follows this
   * owner's own links only; a parent on another instance ends it.
   *
   * A legacy link names no provider, and the lenses resolve it by id on
   * any provider when its own has no such thread. The store cannot list
   * providers, so a legacy link to this thread's id counts as a loop.
   */
  private assertParentIsNotDescendant(threadId: string, threadKey: string, parentKey: string): void {
    const loop = new Error("A thread cannot become a sub-thread of its own sub-thread.");
    const seen = new Set<string>();
    let key: string | undefined = parentKey;
    // Validate the complete ancestry; visited keys also terminate legacy cycles.
    while (key && !seen.has(key)) {
      if (key === threadKey) throw loop;
      seen.add(key);
      const overlay = this.readStoredThread(key);
      const parentId = overlay?.parentThreadId?.trim();
      if (!parentId || overlay!.parentThreadInstanceId) return;
      if (!overlay!.parentThreadBackend && parentId === threadId) throw loop;
      key = buildThreadIdentityKey(overlay!.parentThreadBackend ?? overlay!.backend, parentId);
    }
  }

  async setSubthreadsCollapsed(params: {
    backend: ThreadOverlayState["backend"];
    parentThreadId: string;
    collapsed: boolean;
  }): Promise<ThreadOverlayState> {
    const parentKey = buildThreadIdentityKey(params.backend, params.parentThreadId);
    const parent = this.getThread(parentKey) ?? {
      backend: params.backend,
      threadId: params.parentThreadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const nextState: ThreadOverlayState = {
      ...parent,
      subthreadsCollapsed: params.collapsed,
    };
    this.putThread(parentKey, nextState);
    return nextState;
  }

  /**
   * Directory pin mutators — mirror of `setThreadPin` /
   * `reorderThreadPins` with the `backend` dimension dropped.
   * Directory keys are globally unique so pin order is global. The
   * IPC handler (`navigation:set-directory-pin`) is responsible for
   * rejecting non-directory keys (workspace / unlinked
   * pseudo-directories) before reaching this method — the store
   * itself is generic and will happily persist any string key.
   * See plan: 2026-05-09-002-feat-directory-pinning-plan.md Unit C.
   */
  async setDirectoryPin(params: {
    directoryKey: string;
    pinned?: boolean;
    pinnedRank?: string | null;
  }): Promise<DirectoryOverlayState> {
    if (params.pinned !== undefined
      && (typeof params.pinned !== "boolean" || params.pinnedRank != null)) {
      throw new Error("Provide either pin intent or an explicit legacy rank.");
    }
    return this.stateDb.raw.transaction(() => {
      const current = this.getDirectoryOverlay(params.directoryKey);
      const pinnedRank = params.pinned === undefined ? params.pinnedRank?.trim()
        : params.pinned ? current?.pinnedRank ?? buildAppendPinRank(
          (this.stateDb.raw.prepare(
            `SELECT json_extract(payload, '$.pinnedRank') AS rank FROM directory_overlay
             WHERE json_type(payload, '$.pinnedRank') = 'text'`,
          ).all() as Array<{ rank: string }>).map((row) => row.rank),
        ) : undefined;
      const nextState: DirectoryOverlayState = {
        ...current,
        directoryKey: params.directoryKey,
        pinnedRank: pinnedRank || undefined,
      };
      this.putDirectoryOverlay(params.directoryKey, nextState);
      return nextState;
    })();
  }

  async reorderDirectoryPins(params: {
    directoryKeys?: string[];
    move?: NavigationRelativePinMove;
  }): Promise<Record<string, string>> {
    if (Boolean(params.move) === Boolean(params.directoryKeys)) {
      throw new Error("Provide either a complete directory pin order or one relative move.");
    }
    const pinnedRanks: Record<string, string> = {};
    const write = this.stateDb.raw.transaction(() => {
      const pins = params.move ? this.stateDb.raw.prepare(
        `SELECT directory_key AS key, json_extract(payload, '$.pinnedRank') AS rank
         FROM directory_overlay WHERE json_extract(payload, '$.pinnedRank') IS NOT NULL`,
      ).all() as Array<{ key: string; rank: string }> : [];
      const moveRanks = params.move ? relativePinRanks(pins, params.move) : undefined;
      (moveRanks ? Object.keys(moveRanks) : params.directoryKeys ?? []).forEach((directoryKey, index) => {
        const pinnedRank = moveRanks?.[directoryKey] ?? String((index + 1) * 1024);
        pinnedRanks[directoryKey] = pinnedRank;
        this.putDirectoryOverlay(directoryKey, {
          ...this.getDirectoryOverlay(directoryKey),
          directoryKey,
          pinnedRank,
        });
      });
    });
    write();
    return params.move
      ? (pinnedRanks[params.move.key] ? { [params.move.key]: pinnedRanks[params.move.key]! } : {})
      : pinnedRanks;
  }

  readProjectCheckoutGroups(): ProjectCheckoutGroup[] {
    const payload = this.stateDb.getMeta(PROJECT_CHECKOUT_GROUPS_META_KEY);
    if (!payload) return [];
    // Every navigation read passes through here; an unreadable row must not
    // take Directories down with it. The next save replaces it.
    let groups: unknown;
    try {
      groups = JSON.parse(payload);
    } catch {
      return [];
    }
    return Array.isArray(groups) ? groups.filter((group): group is ProjectCheckoutGroup =>
      typeof group?.preferredPath === "string"
      && Array.isArray(group.paths)
      && group.paths.every((path: unknown) => typeof path === "string")) : [];
  }

  /** The filesystem was checked before this write. Check group membership again inside the transaction. */
  setProjectCheckoutGroup({ projectPath, previousPaths, group }: SetProjectCheckoutGroupRequest): boolean {
    return this.stateDb.raw.transaction(() => {
      const groups = this.readProjectCheckoutGroups();
      const current = groups.find((candidate) => candidate.paths.includes(projectPath));
      if ((current && current.preferredPath !== projectPath)
        || previousPaths.length !== (current?.paths.length ?? 0)
        || previousPaths.some((path) => !current?.paths.includes(path))) {
        throw new Error("The project checkouts changed. Reopen the editor and try again.");
      }
      const otherGroups = groups.filter((candidate) => candidate !== current);
      if (otherGroups.some((candidate) => candidate.paths.some((path) => group.paths.includes(path)))) {
        throw new Error("A checkout is already grouped with another project.");
      }
      const next = group.paths.length > 1 ? group : undefined;
      if (current?.preferredPath === next?.preferredPath && current?.repositoryKey === next?.repositoryKey
        && (!current || current.paths.length === group.paths.length
          && current.paths.every((path) => group.paths.includes(path)))) return false;
      this.stateDb.setMeta(PROJECT_CHECKOUT_GROUPS_META_KEY, JSON.stringify(next ? [...otherGroups, next] : otherGroups));
      return true;
    }).immediate();
  }

  readProjectPathRedirects(): ProjectPathRedirect[] {
    const payload = this.stateDb.getMeta(PROJECT_PATH_REDIRECTS_META_KEY);
    if (!payload) return [];
    let redirects: unknown;
    try {
      redirects = JSON.parse(payload);
    } catch {
      return [];
    }
    return Array.isArray(redirects)
      ? redirects.filter((entry): entry is ProjectPathRedirect =>
          typeof entry?.fromPath === "string"
          && typeof entry?.toPath === "string"
          && typeof entry?.movedAt === "number")
      : [];
  }

  /**
   * Atomically migrate PwrAgent-owned metadata for a moved or relinked project
   * checkout in a single SQLite transaction: records a flattened path redirect,
   * transfers/clears launchpad + directory overlay + git status + checkout
   * groups, and updates thread overlay directory links and worktree snapshots
   * referencing `fromPath`.
   */
  migrateProjectDirectoryPath(params: {
    fromPath: string;
    toPath: string;
    movedAt: number;
    repositoryKey?: string;
  }): { updatedOverlays: number; updatedSnapshots: number } {
    const fromPath = canonicalizeNavigationPath(params.fromPath);
    const toPath = canonicalizeNavigationPath(params.toPath);
    const ignoreCase = process.platform === "win32";
    const fromId = navigationPathIdentity(fromPath, ignoreCase);
    const toId = navigationPathIdentity(toPath, ignoreCase);
    if (!fromPath || !toPath || fromId === toId) {
      return { updatedOverlays: 0, updatedSnapshots: 0 };
    }
    const fromKey = `directory:${fromPath}`;
    const toKey = `directory:${toPath}`;
    const toLabel = path.posix.basename(toPath) || toPath;
    let launchpadChanged = false;

    const result = this.stateDb.raw.transaction(() => {
      // 1. Update flattened redirect table (collapse A->B + B->C into A->C, drop self-cycles).
      const existingRedirects = this.readProjectPathRedirects();
      const nextRedirects: ProjectPathRedirect[] = [];
      for (const entry of existingRedirects) {
        const entryFrom = canonicalizeNavigationPath(entry.fromPath);
        const entryTo = canonicalizeNavigationPath(entry.toPath);
        const entryFromId = navigationPathIdentity(entryFrom, ignoreCase);
        const entryToId = navigationPathIdentity(entryTo, ignoreCase);
        // Drop any old entry with the same source (replaced below) or inverse self-loop.
        if (entryFromId === fromId || entryFromId === toId) continue;
        if (entryToId === fromId) {
          nextRedirects.push({
            fromPath: entryFrom,
            toPath,
            movedAt: params.movedAt,
            ...(params.repositoryKey ?? entry.repositoryKey
              ? { repositoryKey: params.repositoryKey ?? entry.repositoryKey }
              : {}),
          });
        } else {
          nextRedirects.push({
            fromPath: entryFrom,
            toPath: entryTo,
            movedAt: entry.movedAt,
            ...(entry.repositoryKey ? { repositoryKey: entry.repositoryKey } : {}),
          });
        }
      }
      nextRedirects.push({
        fromPath,
        toPath,
        movedAt: params.movedAt,
        ...(params.repositoryKey ? { repositoryKey: params.repositoryKey } : {}),
      });
      this.stateDb.setMeta(PROJECT_PATH_REDIRECTS_META_KEY, JSON.stringify(nextRedirects));

      // 2. Migrate directory launchpad (transfer settings to target if absent, delete old).
      const fromLaunchpad = this.readDirectoryLaunchpad(fromKey);
      const toLaunchpad = this.readDirectoryLaunchpad(toKey);
      if (fromLaunchpad) {
        if (!toLaunchpad) {
          this.writeDirectoryLaunchpad({
            ...fromLaunchpad,
            directoryKey: toKey,
            directoryPath: toPath,
            directoryLabel: toLabel,
            updatedAt: Math.max(fromLaunchpad.updatedAt, params.movedAt),
          });
        } else if (toLaunchpad.hiddenFromDirectoryList && !fromLaunchpad.hiddenFromDirectoryList) {
          this.writeDirectoryLaunchpad({
            ...toLaunchpad,
            hiddenFromDirectoryList: undefined,
            registeredAt: toLaunchpad.registeredAt ?? fromLaunchpad.registeredAt ?? params.movedAt,
            updatedAt: Math.max(toLaunchpad.updatedAt, params.movedAt),
          });
        }
        this.stateDb.raw.prepare("DELETE FROM directory_launchpads WHERE directory_path = ?").run(fromKey);
        launchpadChanged = true;
      }

      // 3. Migrate directory overlay (pin rank, folds, forge automation).
      const fromOverlay = this.getDirectoryOverlay(fromKey);
      if (fromOverlay) {
        const toOverlay = this.getDirectoryOverlay(toKey);
        const mergedOverlay: DirectoryOverlayState = {
          directoryKey: toKey,
          ...(toOverlay?.pinnedRank ?? fromOverlay.pinnedRank
            ? { pinnedRank: toOverlay?.pinnedRank ?? fromOverlay.pinnedRank }
            : {}),
          ...(toOverlay?.directoryThreadsCollapsed !== undefined
            ? { directoryThreadsCollapsed: toOverlay.directoryThreadsCollapsed }
            : fromOverlay.directoryThreadsCollapsed !== undefined
              ? { directoryThreadsCollapsed: fromOverlay.directoryThreadsCollapsed }
              : {}),
          ...(toOverlay?.settledCollapsed !== undefined
            ? { settledCollapsed: toOverlay.settledCollapsed }
            : fromOverlay.settledCollapsed !== undefined
              ? { settledCollapsed: fromOverlay.settledCollapsed }
              : {}),
          ...(toOverlay?.snoozedCollapsed !== undefined
            ? { snoozedCollapsed: toOverlay.snoozedCollapsed }
            : fromOverlay.snoozedCollapsed !== undefined
              ? { snoozedCollapsed: fromOverlay.snoozedCollapsed }
              : {}),
          ...(toOverlay?.forgeAutomation ?? fromOverlay.forgeAutomation
            ? { forgeAutomation: toOverlay?.forgeAutomation ?? fromOverlay.forgeAutomation }
            : {}),
        };
        this.putDirectoryOverlay(toKey, mergedOverlay);
        this.stateDb.raw.prepare("DELETE FROM directory_overlay WHERE directory_key = ?").run(fromKey);
      }

      // 4. Clear stale cached git status for the old path.
      this.stateDb.raw.prepare("DELETE FROM directory_git_status WHERE directory_key = ?").run(fromKey);

      // 5. Rewrite project checkout groups referencing fromPath.
      const groups = this.readProjectCheckoutGroups();
      let groupsChanged = false;
      const nextGroups: ProjectCheckoutGroup[] = [];
      for (const group of groups) {
        const hasFrom = group.paths.some((candidate) => navigationPathIdentity(canonicalizeNavigationPath(candidate), ignoreCase) === fromId)
          || navigationPathIdentity(canonicalizeNavigationPath(group.preferredPath), ignoreCase) === fromId;
        if (!hasFrom) {
          nextGroups.push(group);
          continue;
        }
        groupsChanged = true;
        const rewrittenPaths: string[] = [];
        const seenIds = new Set<string>();
        for (const candidate of group.paths) {
          const canonical = canonicalizeNavigationPath(candidate);
          const replaced = navigationPathIdentity(canonical, ignoreCase) === fromId ? toPath : canonical;
          const id = navigationPathIdentity(replaced, ignoreCase);
          if (!seenIds.has(id)) {
            seenIds.add(id);
            rewrittenPaths.push(replaced);
          }
        }
        if (rewrittenPaths.length > 1) {
          const preferredCanonical = canonicalizeNavigationPath(group.preferredPath);
          const nextPreferred = navigationPathIdentity(preferredCanonical, ignoreCase) === fromId ? toPath : preferredCanonical;
          const nextPreferredId = navigationPathIdentity(nextPreferred, ignoreCase);
          const matchedPreferred = rewrittenPaths.find(
            (candidate) => navigationPathIdentity(candidate, ignoreCase) === nextPreferredId,
          );
          nextGroups.push({
            preferredPath: matchedPreferred ?? rewrittenPaths[0]!,
            paths: rewrittenPaths,
            ...(params.repositoryKey ?? group.repositoryKey
              ? { repositoryKey: params.repositoryKey ?? group.repositoryKey }
              : {}),
          });
        }
      }
      if (groupsChanged) {
        this.stateDb.setMeta(PROJECT_CHECKOUT_GROUPS_META_KEY, JSON.stringify(nextGroups));
      }

      // 6. Rewrite thread overlays whose extraLinkedDirectories or worktreeSnapshots reference fromPath.
      // Pre-filter on the folder basename so Windows backslash-escaped JSON paths match before exact JS filtering.
      let updatedOverlays = 0;
      let updatedSnapshots = 0;
      const likeSeed = path.posix.basename(fromPath) || fromPath;
      const escapedNeedle = likeSeed.replace(/[%_\\]/g, "\\$&");
      const candidateRows = this.stateDb.raw
        .prepare("SELECT thread_id, payload FROM threads WHERE payload LIKE ? ESCAPE '\\'")
        .all(`%${escapedNeedle}%`) as Array<{ thread_id: string; payload: string }>;
      for (const row of candidateRows) {
        let overlay: ThreadOverlayState;
        try {
          overlay = JSON.parse(row.payload) as ThreadOverlayState;
        } catch {
          continue;
        }
        let changed = false;
        let nextExtra = overlay.extraLinkedDirectories;
        if (Array.isArray(overlay.extraLinkedDirectories) && overlay.extraLinkedDirectories.length > 0) {
          const rewritten = overlay.extraLinkedDirectories.map((directory) => {
            const canonical = canonicalizeNavigationPath(directory.path);
            if (navigationPathIdentity(canonical, ignoreCase) !== fromId) return directory;
            changed = true;
            const nextId = navigationPathIdentity(canonicalizeNavigationPath(directory.id), ignoreCase) === fromId
              ? toPath
              : directory.id;
            return {
              ...directory,
              id: nextId,
              path: toPath,
              label: toLabel,
            };
          });
          if (changed) {
            const seenExtra = new Set<string>();
            nextExtra = rewritten.filter((directory) => {
              const dirPathId = navigationPathIdentity(canonicalizeNavigationPath(directory.path), ignoreCase);
              const wtPathId = directory.worktreePath
                ? navigationPathIdentity(canonicalizeNavigationPath(directory.worktreePath), ignoreCase)
                : "";
              const dedupeKey = `${directory.kind}\0${dirPathId}\0${wtPathId}`;
              if (seenExtra.has(dedupeKey)) return false;
              seenExtra.add(dedupeKey);
              return true;
            });
          }
        }
        let nextSnapshots = overlay.worktreeSnapshots;
        if (Array.isArray(overlay.worktreeSnapshots) && overlay.worktreeSnapshots.length > 0) {
          nextSnapshots = overlay.worktreeSnapshots.map((snapshot) => {
            const canonical = canonicalizeNavigationPath(snapshot.repositoryPath);
            if (navigationPathIdentity(canonical, ignoreCase) !== fromId) return snapshot;
            changed = true;
            updatedSnapshots += 1;
            return {
              ...snapshot,
              repositoryPath: toPath,
            };
          });
        }
        if (changed) {
          updatedOverlays += 1;
          this.putThread(row.thread_id, {
            ...overlay,
            extraLinkedDirectories: nextExtra,
            ...(nextSnapshots ? { worktreeSnapshots: nextSnapshots } : {}),
          });
        }
      }

      return { updatedOverlays, updatedSnapshots };
    }).immediate();

    if (launchpadChanged) this.notifyDirectoryLaunchpadsChanged();
    return result;
  }

  countWorktreeSnapshotsForRepository(fromPath: string): number {
    const canonical = canonicalizeNavigationPath(fromPath);
    const ignoreCase = process.platform === "win32";
    const targetId = navigationPathIdentity(canonical, ignoreCase);
    if (!canonical) return 0;
    const likeSeed = path.posix.basename(canonical) || canonical;
    const escapedNeedle = likeSeed.replace(/[%_\\]/g, "\\$&");
    const rows = this.stateDb.raw
      .prepare(
        "SELECT payload FROM threads WHERE payload LIKE '%\"worktreeSnapshots\"%' AND payload LIKE ? ESCAPE '\\'",
      )
      .all(`%${escapedNeedle}%`) as Array<{ payload: string }>;
    let count = 0;
    for (const row of rows) {
      try {
        const overlay = JSON.parse(row.payload) as ThreadOverlayState;
        for (const snapshot of overlay.worktreeSnapshots ?? []) {
          if (navigationPathIdentity(canonicalizeNavigationPath(snapshot.repositoryPath), ignoreCase) === targetId) {
            count += 1;
          }
        }
      } catch {
        // Ignore malformed overlay rows.
      }
    }
    return count;
  }

  async setDirectoryThreadsCollapsed(params: {
    directoryKey: string;
    collapsed: boolean;
    /** Absent folds Unpinned, as it always has. */
    section?: "settled" | "snoozed";
  }): Promise<DirectoryOverlayState> {
    const nextState: DirectoryOverlayState = {
      ...this.getDirectoryOverlay(params.directoryKey),
      directoryKey: params.directoryKey,
      ...(params.section === "settled"
        ? { settledCollapsed: params.collapsed }
        : params.section === "snoozed"
          ? { snoozedCollapsed: params.collapsed }
          : { directoryThreadsCollapsed: params.collapsed }),
    };
    this.putDirectoryOverlay(params.directoryKey, nextState);
    return nextState;
  }

  /**
   * Save a project's Forge Automation in one commit. A value equal to the
   * defaults removes the field. `pausedAt` comes from `now` when the project
   * goes from active to paused, survives saves that keep it paused, and is
   * dropped on resume; a caller-supplied `pausedAt` is ignored.
   */
  async setDirectoryForgeAutomation(params: {
    directoryKey: string;
    automation: ProjectForgeAutomation;
    now: number;
  }): Promise<DirectoryOverlayState> {
    return this.stateDb.raw.transaction(() => {
      const current = this.getDirectoryOverlay(params.directoryKey);
      const previous = current?.forgeAutomation
        ? resolveProjectForgeAutomation(current.forgeAutomation)
        : undefined;
      const { pausedAt: _requested, ...requested } = resolveProjectForgeAutomation(params.automation);
      const automation: ProjectForgeAutomation = requested.paused
        ? { ...requested, pausedAt: previous?.paused && previous.pausedAt ? previous.pausedAt : params.now }
        : requested;
      const { forgeAutomation: _previous, ...rest } = current ?? { directoryKey: params.directoryKey };
      const nextState: DirectoryOverlayState = {
        ...rest,
        directoryKey: params.directoryKey,
        ...(isDefaultProjectForgeAutomation(automation) ? {} : { forgeAutomation: automation }),
      };
      this.putDirectoryOverlay(params.directoryKey, nextState);
      return nextState;
    })();
  }

  /**
   * Persist a remote window's disclosure locally without changing either the
   * owning instance's overlay or this viewer's same-path local directory.
   */
  async setRemoteDirectoryThreadsCollapsed(params: {
    instanceId: string;
    directoryKey: string;
    collapsed: boolean;
    section?: "settled" | "snoozed";
  }): Promise<DirectoryOverlayState> {
    const nextState: RemoteDirectoryOverlayPayload = {
      ...this.readRemoteDirectoryOverlay(params.instanceId, params.directoryKey),
      directoryKey: params.directoryKey,
      ...(params.section === "settled"
        ? { settledCollapsed: params.collapsed }
        : params.section === "snoozed"
          ? { snoozedCollapsed: params.collapsed }
          : { directoryThreadsCollapsed: params.collapsed }),
    };
    this.writeRemoteDirectoryOverlay(params.instanceId, nextState);
    return nextState;
  }

  private readRemoteDirectoryOverlay(
    instanceId: string,
    directoryKey: string,
  ): RemoteDirectoryOverlayPayload | undefined {
    const row = this.stateDb.raw
      .prepare(
        `SELECT payload FROM remote_directory_overlay
         WHERE instance_id = ? AND directory_key = ?`,
      )
      .get(instanceId, directoryKey) as { payload: string } | undefined;
    return row
      ? JSON.parse(row.payload) as RemoteDirectoryOverlayPayload
      : undefined;
  }

  private writeRemoteDirectoryOverlay(
    instanceId: string,
    payload: RemoteDirectoryOverlayPayload,
  ): void {
    this.stateDb.raw
      .prepare(
        `INSERT OR REPLACE INTO remote_directory_overlay(
           instance_id,
           directory_key,
           payload
         ) VALUES (?, ?, ?)`,
      )
      .run(instanceId, payload.directoryKey, JSON.stringify(payload));
  }

  async readRemoteDirectoryOverlays(params: {
    instanceId: string;
    directoryKeys?: string[];
  }): Promise<Record<string, DirectoryOverlayState>> {
    const keys = params.directoryKeys ? [...new Set(params.directoryKeys)] : undefined;
    if (keys && keys.length > 101) throw new Error("Remote directory overlay lookup exceeds the bounded page budget.");
    if (keys && !keys.length) return {};
    const rows = (keys
      ? this.stateDb.raw.prepare(
        `SELECT directory_key, payload FROM remote_directory_overlay
         WHERE instance_id = ? AND directory_key IN (SELECT value FROM json_each(?))`,
      ).all(params.instanceId, JSON.stringify(keys))
      : this.stateDb.raw.prepare(
        `SELECT directory_key, payload FROM remote_directory_overlay WHERE instance_id = ?`,
      ).all(params.instanceId)) as Array<{
        directory_key: string;
        payload: string;
      }>;
    return Object.fromEntries(
      rows.map((row) => [
        row.directory_key,
        JSON.parse(row.payload) as DirectoryOverlayState,
      ]),
    );
  }

  async getDirectoryOverlayState(params: {
    directoryKey: string;
  }): Promise<DirectoryOverlayState | undefined> {
    return this.getDirectoryOverlay(params.directoryKey);
  }

  async readAllDirectoryOverlays(): Promise<Record<string, DirectoryOverlayState>> {
    return this.readAllDirectoryOverlaysSync();
  }

  async readStarMapArrangement(): Promise<StarMapArrangementEntry[]> {
    const rows = this.stateDb.raw
      .prepare("SELECT payload FROM star_map_arrangement")
      .all() as { payload: string }[];
    return rows
      .map((row) => JSON.parse(row.payload) as unknown)
      .filter(isStarMapArrangementEntry)
      .map(normalizeStarMapArrangementEntry);
  }

  async readStarMapArrangementPage(afterKey?: string): Promise<{
    entries: StarMapArrangementEntry[];
    nextKey?: string;
  }> {
    const rows = this.stateDb.raw.prepare(
      "SELECT entry_key, payload FROM star_map_arrangement WHERE entry_key > ? ORDER BY entry_key LIMIT 100",
    ).all(afterKey ?? "") as { entry_key: string; payload: string }[];
    return {
      entries: rows.map((row) => JSON.parse(row.payload) as unknown)
        .filter(isStarMapArrangementEntry).map(normalizeStarMapArrangementEntry),
      ...(rows.length === 100 ? { nextKey: rows.at(-1)!.entry_key } : {}),
    };
  }

  /**
   * LWW-merge arrangement entries into the table. Returns the accepted
   * (newer-than-stored) entries so the federation layer re-broadcasts
   * deltas only; an empty accepted list means the merge was a no-op.
   */
  async mergeStarMapArrangement(
    incoming: StarMapArrangementEntry[],
  ): Promise<{ accepted: StarMapArrangementEntry[] }> {
    const accepted: StarMapArrangementEntry[] = [];
    const write = this.stateDb.raw.transaction(() => {
      const select = this.stateDb.raw.prepare(
        "SELECT payload FROM star_map_arrangement WHERE entry_key = ?",
      );
      const upsert = this.stateDb.raw.prepare(
        `INSERT OR REPLACE INTO star_map_arrangement(entry_key, payload)
         VALUES (?, ?)`,
      );
      for (const rawEntry of incoming) {
        const entry = normalizeStarMapArrangementEntry(rawEntry);
        if (!isStarMapArrangementEntry(entry)) continue;
        const storageEntry = encodeStarMapArrangementEntryForStorage(entry);
        const key = starMapArrangementEntryKey(storageEntry);
        const row = select.get(key) as { payload: string } | undefined;
        const existing = row
          ? normalizeStarMapArrangementEntry(
              JSON.parse(row.payload) as StarMapArrangementEntry,
            )
          : undefined;
        const merged = mergeStarMapArrangementEntries(
          existing ? [existing] : [],
          [entry],
        );
        if (!merged.changed) continue;
        upsert.run(key, JSON.stringify(storageEntry));
        accepted.push(entry);
      }
    });
    write();
    return { accepted };
  }

  async readStarMapWorkspace(): Promise<StarMapWorkspaceState> {
    const row = this.stateDb.raw
      .prepare(
        `SELECT revision, updated_at, payload FROM star_map_workspace
         WHERE workspace_key = ?`,
      )
      .get(STAR_MAP_WORKSPACE_KEY) as
      | { revision: number; updated_at: number; payload: string }
      | undefined;
    if (!row) return emptyStarMapWorkspaceState();
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload) as unknown;
    } catch {
      return {
        ...emptyStarMapWorkspaceState(),
        revision: row.revision,
        updatedAt: row.updated_at,
      };
    }
    assertSupportedStarMapWorkspacePayload(payload);
    const snapshot = parseStarMapWorkspaceSnapshot(payload);
    if (!snapshot) {
      return {
        ...emptyStarMapWorkspaceState(),
        revision: row.revision,
        updatedAt: row.updated_at,
      };
    }
    return {
      ...snapshot,
      revision: row.revision,
      updatedAt: row.updated_at,
    };
  }

  async writeStarMapWorkspace(
    snapshot: StarMapWorkspaceSnapshot,
    baseRevision: number,
  ): Promise<StarMapWorkspaceState> {
    if (!isStarMapWorkspaceSnapshot(snapshot)) {
      throw new Error("Invalid Star Map workspace");
    }
    const updatedAt = Date.now();
    const write = this.stateDb.raw.transaction(() => {
      const current = this.stateDb.raw.prepare(
        `SELECT revision, payload FROM star_map_workspace
         WHERE workspace_key = ?`,
      ).get(STAR_MAP_WORKSPACE_KEY) as
        | { revision: number; payload: string }
        | undefined;
      if (current) {
        try {
          assertSupportedStarMapWorkspacePayload(
            JSON.parse(current.payload) as unknown,
          );
        } catch (error) {
          if (error instanceof UnsupportedStarMapWorkspaceVersionError) {
            throw error;
          }
          // Malformed same-version payloads remain recoverable by a guarded
          // revision-matched write, as the read path already promises.
        }
      }
      const currentRevision = current?.revision ?? 0;
      if (currentRevision !== baseRevision) {
        throw new Error(
          `Star Map workspace revision conflict: expected ${baseRevision}, found ${currentRevision}`,
        );
      }
      const revision = currentRevision + 1;
      this.stateDb.raw.prepare(
        `INSERT OR REPLACE INTO star_map_workspace(
           workspace_key,
           revision,
           updated_at,
           payload
         ) VALUES (?, ?, ?, ?)`,
      ).run(
        STAR_MAP_WORKSPACE_KEY,
        revision,
        updatedAt,
        JSON.stringify(snapshot),
      );
      return revision;
    });
    const revision = write();
    return {
      ...snapshot,
      revision,
      updatedAt,
    };
  }

  async setThreadPullRequests(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    prs: PrSummary[];
    fetchedAt?: number;
    refreshKey?: string;
    /**
     * Maps a stored status key to the key its repository has now. A forge
     * that renamed a repository answers its PRs under the new name, so a
     * detachment recorded under the old one must keep filtering them.
     */
    canonicalizePrKey?: (key: string) => string;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const stored = this.getThread(threadKey);
    const current = stored ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const fetchedAt = params.fetchedAt ?? Date.now();
    // An unchanged lookup that was not written still counts as the newest
    // observation, so a slower, older lookup cannot overwrite its result.
    const observed = this.withUnwrittenPrsFetchedAt(threadKey, current) ?? current;
    if (
      observed.prsFetchedAt !== undefined
      && observed.prsFetchedAt > fetchedAt
    ) {
      return observed;
    }
    const canonicalizePrKey = params.canonicalizePrKey ?? ((key: string) => key);
    // Thread-local intent survives a lookup, which reports provider status only.
    const intentByKey = new Map((current.prs ?? [])
      .map((pr) => [canonicalizePrKey(buildPullRequestStatusKey(pr)), pullRequestAttachmentIntent(pr)] as const));
    const { detachedPrKeys, releasedPrKeys } = canonicalizeDetachedPrKeys({
      detachedPrKeys: current.detachedPrKeys,
      attachedPrKeys: (current.prs ?? []).map(buildPullRequestStatusKey),
      canonicalizePrKey,
    });
    const detachedPrs = mergePrSummariesByStatusKey(
      // A released duplicate would come back as its own chip after a restart,
      // before the forge names its repository again.
      current.detachedPrs?.filter((pr) => !releasedPrKeys.has(buildPullRequestStatusKey(pr))),
      collectDetachedPrs(params.prs, detachedPrKeys),
    );
    const nextState: ThreadOverlayState = {
      ...current,
      detachedPrKeys,
      detachedPrs,
      prs: filterDetachedPrs(params.prs, detachedPrKeys).map((pr) => {
        // Only the operator's switch sets autoFixOff, and it writes the
        // stored row. A lookup's rows were read before its fetch, so the
        // stored row decides, or a switch made meanwhile would be undone.
        const { autoFixOff: _staleAutoFixOff, ...status } = pr;
        return normalizePrSummary({
          ...status,
          ...pullRequestAttachmentIntent(intentByKey.get(canonicalizePrKey(buildPullRequestStatusKey(pr)))),
        });
      }),
      prsFetchedAt: fetchedAt,
      prsRefreshKey: params.refreshKey,
    };
    // A lookup that found what is stored refreshes only its stamp, at most
    // once per stamp interval. Until then this process keeps the exact time in
    // memory; the stored stamp only seeds the lookup registry after a restart.
    if (
      stored
      && stored.prsRefreshKey === nextState.prsRefreshKey
      && isStampFresh(stored.prsFetchedAt, fetchedAt)
      && sameJson(stored.prs, nextState.prs)
      && sameJson(stored.detachedPrKeys, nextState.detachedPrKeys)
      && sameJson(stored.detachedPrs, nextState.detachedPrs)
    ) {
      this.unwrittenPrsFetchedAt.set(threadKey, fetchedAt);
      return nextState;
    }
    this.putThread(threadKey, nextState);
    this.unwrittenPrsFetchedAt.delete(threadKey);
    return nextState;
  }

  async detachThreadPullRequest(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    pr: Pick<PrSummary, "provider" | "org" | "repo" | "number">;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const nextDetachedKeys = [
      ...new Set([
        ...normalizeDetachedPrKeys(current.detachedPrKeys),
        buildPullRequestStatusKey(params.pr),
      ]),
    ].sort((left, right) => left.localeCompare(right));
    const currentPrs = (current.prs ?? []).map(normalizePrSummary);
    const detachedPrs = mergePrSummariesByStatusKey(
      current.detachedPrs,
      collectDetachedPrs(currentPrs, nextDetachedKeys),
    );
    const nextState: ThreadOverlayState = {
      ...current,
      detachedPrKeys: nextDetachedKeys,
      detachedPrs,
      prs: filterDetachedPrs(currentPrs, nextDetachedKeys),
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async addThreadPullRequestReference(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    pr: PrSummary;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const normalizedPr = normalizePrSummary({ ...params.pr, explicitlyAttached: true });
    const prKey = buildPullRequestStatusKey(normalizedPr);
    const detachedPrKeys = normalizeDetachedPrKeys(current.detachedPrKeys).filter(
      (key) => key !== prKey,
    );
    const detachedPrs = mergePrSummariesByStatusKey(
      undefined,
      (current.detachedPrs ?? []).filter(
        (pr) => buildPullRequestStatusKey(pr) !== prKey,
      ),
    );
    const prs = mergePrSummariesByStatusKey(current.prs, [normalizedPr]) ?? [];
    const nextState: ThreadOverlayState = {
      ...current,
      detachedPrKeys,
      detachedPrs,
      prs,
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  /**
   * Switch Auto-fix off, or back on, for one attached PR of a thread whose
   * Auto-fix stays on. `matchesPrKey` takes a stored row's status key, so a
   * row stored under a renamed repository's old name still matches.
   */
  async setThreadPullRequestAutoFixOff(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    matchesPrKey: (prKey: string) => boolean;
    off: boolean;
  }): Promise<{ state: ThreadOverlayState | undefined; changed: boolean }> {
    return this.stateDb.raw.transaction(() => {
      const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
      const current = this.getThread(threadKey);
      if (!current?.prs?.length) return { state: current, changed: false };
      let changed = false;
      const prs = current.prs.map((pr) => {
        if (!params.matchesPrKey(buildPullRequestStatusKey(pr)) || (pr.autoFixOff === true) === params.off) return pr;
        changed = true;
        const next = { ...pr };
        if (params.off) next.autoFixOff = true;
        else delete next.autoFixOff;
        return normalizePrSummary(next);
      });
      if (!changed) return { state: current, changed };
      const nextState: ThreadOverlayState = { ...current, prs };
      this.putThread(threadKey, nextState);
      return { state: nextState, changed };
    }).immediate();
  }

  async readPrStatusCache(prKey?: string | readonly string[]): Promise<Record<string, PrStatusCacheEntry>> {
    if (typeof prKey === "object" && prKey.length === 0) return {};
    const rows = (prKey === undefined
      ? this.stateDb.raw.prepare(
        `SELECT pr_key, provider, fetched_at, payload
         FROM pr_status_cache`,
      ).all()
      : typeof prKey === "string" ? this.stateDb.raw.prepare(
        `SELECT pr_key, provider, fetched_at, payload
         FROM pr_status_cache WHERE pr_key = ?`,
      ).all(prKey) : this.stateDb.raw.prepare(
        `SELECT pr_key, provider, fetched_at, payload
         FROM pr_status_cache WHERE pr_key IN (SELECT value FROM json_each(?))`,
      ).all(JSON.stringify(prKey))) as Array<{
        pr_key: string;
        provider: string | null;
        fetched_at: number;
        payload: string;
      }>;

    const entries: Record<string, PrStatusCacheEntry> = {};
    for (const row of rows) {
      try {
        const provider = normalizePullRequestProvider(row.provider ?? undefined);
        const pr = normalizePrSummary({
          ...(JSON.parse(row.payload) as PrSummary),
          provider,
        });
        const prKey = buildPullRequestStatusKey(pr);
        // A legacy source-repo key and a corrected destination key can both
        // survive on disk. Row order must not choose the older observation.
        if ((entries[prKey]?.fetchedAt ?? -Infinity) > row.fetched_at) continue;
        entries[prKey] = {
          prKey,
          provider: pr.provider,
          fetchedAt: row.fetched_at,
          pr,
        };
      } catch {
        // Ignore malformed cache rows. A future refresh rewrites the row.
      }
    }
    return entries;
  }

  async writePrStatusCacheEntries(entries: PrStatusCacheEntry[]): Promise<void> {
    if (entries.length === 0) {
      return;
    }
    const insert = this.stateDb.raw.prepare(
      `INSERT INTO pr_status_cache(
         pr_key,
         provider,
         org,
         repo,
         number,
         fetched_at,
         payload
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(pr_key) DO UPDATE SET
         provider = excluded.provider,
         org = excluded.org,
         repo = excluded.repo,
         number = excluded.number,
         fetched_at = excluded.fetched_at,
         payload = excluded.payload
       WHERE excluded.fetched_at >= pr_status_cache.fetched_at`,
    );
    const write = this.stateDb.raw.transaction(() => {
      for (const entry of entries) {
        const pr = normalizePrSummary(entry.pr);
        insert.run(
          buildPullRequestStatusKey(pr),
          pr.provider,
          pr.org,
          pr.repo,
          pr.number,
          entry.fetchedAt,
          JSON.stringify(pr),
        );
      }
    });
    write();
  }

  async readPrLookupCache(): Promise<Record<string, PrLookupCacheEntry>> {
    const rows = this.stateDb.raw
      .prepare(
        `SELECT lookup_key, provider, branch, directory_paths, fetched_at, payload
         FROM pr_lookup_cache`,
      )
      .all() as Array<{
        lookup_key: string;
        provider: string | null;
        branch: string;
        directory_paths: string;
        fetched_at: number;
        payload: string;
      }>;

    const entries: Record<string, PrLookupCacheEntry> = {};
    for (const row of rows) {
      try {
        const provider = normalizePullRequestProvider(row.provider ?? undefined);
        const directoryPaths = JSON.parse(row.directory_paths) as string[];
        const lookupKey = getPrLookupCacheKey({
          provider,
          branch: row.branch,
          directoryPaths,
        });
        entries[lookupKey] = {
          lookupKey,
          provider,
          branch: row.branch,
          directoryPaths,
          fetchedAt: row.fetched_at,
          prs: (JSON.parse(row.payload) as PrSummary[]).map((pr) =>
            normalizePrSummary({ ...pr, provider: pr.provider ?? provider }),
          ),
        };
      } catch {
        // Ignore malformed cache rows. A future refresh rewrites the row.
      }
    }
    return entries;
  }

  async writePrLookupCacheEntry(entry: PrLookupCacheEntry): Promise<void> {
    this.stateDb.raw
      .prepare(
        `INSERT INTO pr_lookup_cache(
           lookup_key,
           provider,
           branch,
           directory_paths,
           fetched_at,
           payload
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(lookup_key) DO UPDATE SET
           provider = excluded.provider,
           branch = excluded.branch,
           directory_paths = excluded.directory_paths,
           fetched_at = excluded.fetched_at,
           payload = excluded.payload
         WHERE excluded.fetched_at >= pr_lookup_cache.fetched_at`,
      )
      .run(
        entry.lookupKey,
        normalizePullRequestProvider(entry.provider),
        entry.branch,
        JSON.stringify(entry.directoryPaths),
        entry.fetchedAt,
        JSON.stringify(entry.prs.map(normalizePrSummary)),
      );
  }

  /**
   * Changes whenever another connection commits to this database, such as a
   * second PwrAgent instance on the same profile. Commits on this connection
   * do not move it; archive cleanup fences those through its own writers.
   */
  readArchiveCleanupChangeToken(): string {
    return String(this.stateDb.raw.pragma("data_version", { simple: true }));
  }

  /** Cleanup projects ownership, grouping and Factory checkout generations. */
  async getArchiveCleanupOverlayStates(params: {
    backend: ThreadOverlayState["backend"];
    threadIds: string[];
  }): Promise<Record<string, ThreadOverlayState | undefined>> {
    if (params.threadIds.length > 25) throw new Error("Archive overlay slice exceeded 25 identities.");
    const requested = params.threadIds.map((id) => ({
      id, key: encodeThreadIdentityKeyForStorage(buildThreadIdentityKey(params.backend, id)),
    }));
    const rows = this.stateDb.raw.prepare(`
      SELECT json_extract(requested.value, '$.id') AS id,
        CASE WHEN threads.payload IS NULL THEN NULL ELSE json_object(
          'backend', json_extract(threads.payload, '$.backend'),
          'threadId', json_extract(threads.payload, '$.threadId'),
          'extraLinkedDirectories', json_extract(threads.payload, '$.extraLinkedDirectories'),
          'retainedWorktrees', json_extract(threads.payload, '$.retainedWorktrees'),
          'worktreeSnapshots', json(NULLIF((
            SELECT json_group_array(json(snapshot.value))
            FROM json_each(threads.payload, '$.worktreeSnapshots') AS snapshot
            WHERE json_extract(snapshot.value, '$.snapshotRef') GLOB ?
          ), '[]')),
          'parentThreadId', json_extract(threads.payload, '$.parentThreadId'),
          'parentThreadBackend', json_extract(threads.payload, '$.parentThreadBackend'),
          'parentThreadInstanceId', json_extract(threads.payload, '$.parentThreadInstanceId'),
          'archiveRetentionStartedAt', json_extract(threads.payload, '$.archiveRetentionStartedAt'),
          'archiveTombstonedAt', json_extract(threads.payload, '$.archiveTombstonedAt')
        ) END AS payload
      FROM json_each(?) AS requested
      LEFT JOIN threads ON threads.thread_id = json_extract(requested.value, '$.key')
    `).all(`${FACTORY_WORKTREE_SNAPSHOT_REF_PREFIX}*`, JSON.stringify(requested)) as Array<{ id: string; payload: string | null }>;
    return Object.fromEntries(rows.map((row) => {
      // json_object materializes absent optional fields as JSON null. The
      // overlay contract uses absence, especially for archive tombstones;
      // null must not turn every persisted thread into a tombstoned thread.
      const state = row.payload === null ? undefined : Object.fromEntries(
        Object.entries(JSON.parse(row.payload) as Record<string, unknown>).filter(([, value]) => value !== null),
      ) as ThreadOverlayState;
      return [row.id, state ? normalizeThreadOverlayState(state) : undefined];
    }));
  }

  /** Ordinary listing rows need mutable metadata, not transcript activities.
   * Native-worker usage repair reads the required worker overlays separately.
   * Project in SQLite so histories do not cross the native/JS boundary or get
   * parsed into JS objects. Read afresh on every call, including in transactions
   * and after writes from another process. Keep the full read contract separate.
   */
  async getThreadListingOverlayStates(params: {
    backend: ThreadOverlayState["backend"];
    threadIds: string[];
    /** Attach pending PR auto-dispatch claims, as the full read does. */
    withPrAutoDispatchPending?: boolean;
  }): Promise<Record<string, ThreadOverlayState | undefined>> {
    const ids = [...new Set(params.threadIds)];
    const entries: Array<[string, ThreadOverlayState | undefined]> = [];
    for (let offset = 0; offset < ids.length; offset += 500) {
      const requested = ids.slice(offset, offset + 500).map((id) => ({
        id, key: encodeThreadIdentityKeyForStorage(buildThreadIdentityKey(params.backend, id)),
      }));
      // Remove only transcript fields, plus any legacy card array a row the
      // one-time move has not reached still holds. Retain every metadata field
      // (including workspace snapshots and federation parent identity).
      // json_remove parses the source once, rather than one extract per field.
      const rows = this.stateDb.raw.prepare(`
        SELECT json_extract(requested.value, '$.id') AS id,
          json_remove(threads.payload, '$.immutableUsageActivities', '$.managedReviewEntries',
            '$.permissionTransitionLog', '$.messagingBindingTransitionLog',
            '$.turnFailureLog', '$.questionnaireActivityLog', '$.rewindLog', '$.launchedThreadLog', '$.subAgents') AS payload
        FROM json_each(?) AS requested
        LEFT JOIN threads ON threads.thread_id = json_extract(requested.value, '$.key')
      `).all(JSON.stringify(requested)) as Array<{ id: string; payload: string | null }>;
      const overlays = rows.map((row) => row.payload === null ? undefined : this.withCodexEnvironmentLiveOutput(
        normalizeThreadOverlayState(JSON.parse(row.payload)),
      ));
      const withPending = params.withPrAutoDispatchPending ? this.withPrAutoDispatchPending(overlays) : overlays;
      rows.forEach((row, index) => entries.push([row.id, withPending[index]]));
    }
    return Object.fromEntries(entries);
  }

  async getThreadOverlayStates(params: {
    backend: ThreadOverlayState["backend"];
    threadIds: string[];
  }): Promise<Record<string, ThreadOverlayState | undefined>> {
    const threadIds = [...new Set(params.threadIds)];
    const entries: Array<[string, ThreadOverlayState | undefined]> = [];
    // Keep result materialization bounded and use indexed identity lookups.
    // No retained overlays: callers may mutate them and other connections may
    // update either table between listings.
    for (let offset = 0; offset < threadIds.length; offset += 500) {
      const requested = threadIds.slice(offset, offset + 500).map((id) => ({
        id,
        key: encodeThreadIdentityKeyForStorage(buildThreadIdentityKey(params.backend, id)),
      }));
      const rows = this.stateDb.raw.prepare(`
        SELECT json_extract(requested.value, '$.id') AS id, threads.payload
        FROM json_each(?) AS requested
        LEFT JOIN threads ON threads.thread_id = json_extract(requested.value, '$.key')
      `).all(JSON.stringify(requested)) as Array<{ id: string; payload: string | null }>;
      const overlays = this.withPrAutoDispatchPending(rows.map((row) =>
        row.payload === null ? undefined : this.withCodexEnvironmentLiveOutput(
          normalizeThreadOverlayState(JSON.parse(row.payload)),
        )));
      rows.forEach((row, index) => entries.push([row.id, overlays[index]]));
    }
    return Object.fromEntries(entries);
  }

  /**
   * Auto-fix state for the navigation index's thread rows. The compact
   * overlay projection is cached by `threads` writes, and a claim lives in
   * its own table, so this reads claims on every index build. A pending
   * claim becomes the row's cancellable `prAutoDispatchPending`, as in the
   * full read. The returned keys also include a claim being tried (between
   * a dispatch's claim and its busy refund), which marks the row active so
   * its Scheduled chip does not drop for a refresh that lands mid-attempt.
   */
  private attachNavigationPrAutoDispatchClaims(overlays: Record<string, ThreadOverlayState | undefined>): ReadonlySet<string> {
    // At most one active claim per thread (idx_pr_auto_dispatch_active_thread),
    // and few at all: read them, not one lookup per listed thread.
    const claims = this.stateDb.raw.prepare(`
      SELECT backend, thread_id, status, payload FROM pr_auto_dispatch_claims
      WHERE status IN ('pending', 'dispatching')
    `).all() as Array<{ backend: ThreadOverlayState["backend"]; thread_id: string; status: string; payload: string }>;
    const active = new Set<string>();
    for (const claim of claims) {
      const key = buildThreadIdentityKey(claim.backend, claim.thread_id);
      const overlay = overlays[key];
      if (!overlay) continue;
      active.add(key);
      const record = claim.status === "pending" ? parsePrAutoDispatchPendingRecord(claim.payload) : undefined;
      if (record) overlays[key] = { ...overlay, prAutoDispatchPending: record.pending };
    }
    return active;
  }

  /**
   * Attach pending PR auto-dispatch claims, as `getThread` does, in one
   * statement for the batch. Reads claims by the decoded identity; never
   * json_extracts the overlay payloads.
   */
  private withPrAutoDispatchPending(
    overlays: ReadonlyArray<ThreadOverlayState | undefined>,
  ): Array<ThreadOverlayState | undefined> {
    const identities = overlays.flatMap((overlay) => overlay
      ? [{ backend: overlay.backend, threadId: overlay.threadId }] : []);
    if (identities.length === 0) return [...overlays];
    const pendingRows = this.stateDb.raw.prepare(`
      SELECT json_extract(requested.value, '$.backend') AS backend,
        json_extract(requested.value, '$.threadId') AS thread_id, claims.payload
      FROM json_each(?) AS requested
      LEFT JOIN pr_auto_dispatch_claims AS claims
        ON claims.backend = json_extract(requested.value, '$.backend')
        AND claims.thread_id = json_extract(requested.value, '$.threadId')
        AND claims.status = 'pending'
    `).all(JSON.stringify(identities)) as Array<{
      backend: ThreadOverlayState["backend"]; thread_id: string; payload: string | null;
    }>;
    const pendingByKey = new Map(pendingRows.map((row) => [
      buildThreadIdentityKey(row.backend, row.thread_id),
      row.payload ? parsePrAutoDispatchPendingRecord(row.payload) : undefined,
    ]));
    return overlays.map((overlay) => {
      const pending = overlay && pendingByKey.get(buildThreadIdentityKey(overlay.backend, overlay.threadId));
      return overlay && pending ? { ...overlay, prAutoDispatchPending: pending.pending } : overlay;
    });
  }

  private upsertWorktreeSnapshotSync(params: {
    backend: ThreadOverlayState["backend"];
    snapshot: WorktreeSnapshotSummary;
    threadId: string;
  }): ThreadOverlayState {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const nextSnapshots = [
      ...(current.worktreeSnapshots ?? []).filter(
        (s) => s.id !== params.snapshot.id,
      ),
      params.snapshot,
    ].sort((a, b) => a.worktreePath.localeCompare(b.worktreePath));
    const nextState: ThreadOverlayState = {
      ...current,
      worktreeSnapshots: nextSnapshots,
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async upsertWorktreeSnapshot(params: {
    backend: ThreadOverlayState["backend"];
    snapshot: WorktreeSnapshotSummary;
    threadId: string;
  }): Promise<ThreadOverlayState> {
    return this.upsertWorktreeSnapshotSync(params);
  }

  async upsertWorktreeSnapshots(
    entries: ReadonlyArray<{
      backend: ThreadOverlayState["backend"];
      snapshot: WorktreeSnapshotSummary;
      threadId: string;
    }>,
  ): Promise<ThreadOverlayState[]> {
    if (entries.length === 0) return [];
    if (entries.length === 1) return [this.upsertWorktreeSnapshotSync(entries[0]!)];
    return this.stateDb.raw.transaction(() =>
      entries.map((entry) => this.upsertWorktreeSnapshotSync(entry)),
    )();
  }

  async setThreadExecutionMode(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    executionMode: ThreadExecutionMode;
    updatedAt?: number;
    codexSkillProfile?: ThreadOverlayState["codexSkillProfile"];
    codexAgentToolsMcp?: true;
    codexAgentToolsMcpTransport?: ThreadOverlayState["codexAgentToolsMcpTransport"];
    codexCapabilityToolNames?: string[];
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const stored = this.getThread(threadKey);
    const current = stored ?? {
      backend: params.backend,
      threadId: params.threadId,
      extraLinkedDirectories: [],
    };
    const nextState: ThreadOverlayState = {
      ...current,
      executionMode: params.executionMode,
      executionModeUpdatedAt: params.updatedAt ?? Date.now(),
      ...(params.codexSkillProfile ? { codexSkillProfile: params.codexSkillProfile } : {}),
      ...(params.codexAgentToolsMcp ? { codexAgentToolsMcp: true } : {}),
      ...(params.codexAgentToolsMcpTransport ? { codexAgentToolsMcpTransport: params.codexAgentToolsMcpTransport } : {}),
      ...(params.codexCapabilityToolNames ? {
        codexCapabilityToolNames: params.codexCapabilityToolNames, codexCheckoutToolsRecorded: true as const,
      } : {}),
    };
    // Every turn start re-asserts the mode. Only an ACP thread reads the
    // timestamp (to rank the overlay against a provider snapshot), so an
    // unchanged mode elsewhere writes nothing.
    if (
      stored
      && stored.executionMode === nextState.executionMode
      && stored.codexSkillProfile === nextState.codexSkillProfile
      && stored.codexAgentToolsMcp === nextState.codexAgentToolsMcp
      && stored.codexAgentToolsMcpTransport === nextState.codexAgentToolsMcpTransport
      && stored.codexCapabilityToolNames === nextState.codexCapabilityToolNames
      && stored.codexCheckoutToolsRecorded === nextState.codexCheckoutToolsRecorded
      && (
        !isAcpBackendId(params.backend)
        || stored.executionModeUpdatedAt === nextState.executionModeUpdatedAt
      )
    ) {
      return stored;
    }
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async appendPermissionTransition(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    transition: ThreadPermissionTransition;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const nextLog = [
      ...(current.permissionTransitionLog ?? []),
      params.transition,
    ];
    const trimmed =
      nextLog.length > MAX_PERMISSION_TRANSITION_LOG_ENTRIES
        ? nextLog.slice(nextLog.length - MAX_PERMISSION_TRANSITION_LOG_ENTRIES)
        : nextLog;
    const nextState: ThreadOverlayState = {
      ...current,
      permissionTransitionLog: trimmed,
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async appendMessagingBindingTransition(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    transition: ThreadMessagingBindingTransition;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const nextLog = [
      ...(current.messagingBindingTransitionLog ?? []),
      params.transition,
    ];
    const trimmed =
      nextLog.length > MAX_MESSAGING_BINDING_TRANSITION_LOG_ENTRIES
        ? nextLog.slice(
            nextLog.length - MAX_MESSAGING_BINDING_TRANSITION_LOG_ENTRIES,
          )
        : nextLog;
    const nextState: ThreadOverlayState = {
      ...current,
      messagingBindingTransitionLog: trimmed,
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async appendTurnFailure(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    failure: ThreadTurnFailure;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    // Dedupe by turnId: a turn fails once, but `turn/failed` can be
    // re-observed (reconnect / replay). Keep the first-seen entry so the
    // transcript marker's timestamp stays anchored to where it happened.
    if (
      (current.turnFailureLog ?? []).some(
        (entry) => entry.turnId === params.failure.turnId,
      )
    ) {
      return current;
    }
    const nextLog = [...(current.turnFailureLog ?? []), params.failure];
    const trimmed =
      nextLog.length > MAX_TURN_FAILURE_LOG_ENTRIES
        ? nextLog.slice(nextLog.length - MAX_TURN_FAILURE_LOG_ENTRIES)
        : nextLog;
    const nextState: ThreadOverlayState = {
      ...current,
      turnFailureLog: trimmed,
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async setTurnFailureCodexInvalidIdRecovery(params: {
    threadId: string;
    turnId: string;
    recovery: NonNullable<ThreadTurnFailure["codexInvalidIdRecovery"]>;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey("codex", params.threadId);
    const current = this.getThread(threadKey);
    const failureIndex = current?.turnFailureLog?.findIndex(
      (entry) => entry.turnId === params.turnId,
    ) ?? -1;
    if (!current || failureIndex === -1) {
      throw new Error(
        `Cannot record Codex invalid-ID recovery without failed turn ${params.turnId}`,
      );
    }
    const nextLog = [...current.turnFailureLog!];
    nextLog[failureIndex] = {
      ...nextLog[failureIndex]!,
      codexInvalidIdRecovery: params.recovery,
    };
    const nextState: ThreadOverlayState = {
      ...current,
      codexInvalidIdRecoveryLastAttemptedAt: params.recovery.attemptedAt,
      turnFailureLog: nextLog,
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async appendQuestionnaireActivity(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    activity: ThreadQuestionnaireActivity;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const existing = current.questionnaireActivityLog ?? [];
    if (existing.some((entry) => entry.requestId === params.activity.requestId)) {
      return current;
    }
    const nextLog = [
      ...existing,
      params.activity,
    ].sort((left, right) => left.createdAt - right.createdAt);
    const trimmed =
      nextLog.length > MAX_QUESTIONNAIRE_ACTIVITY_LOG_ENTRIES
        ? nextLog.slice(nextLog.length - MAX_QUESTIONNAIRE_ACTIVITY_LOG_ENTRIES)
        : nextLog;
    const nextState: ThreadOverlayState = {
      ...current,
      questionnaireActivityLog: trimmed,
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async appendLaunchedThread(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    launch: ThreadLaunchedThread;
  }): Promise<ThreadOverlayState> {
    return this.writeLaunchedThread(params).state;
  }

  /** Atomically keep the original card if an accepted launch is redelivered. */
  async recordLaunchedThreadOnce(params: Parameters<SqliteOverlayStore["appendLaunchedThread"]>[0]): Promise<boolean> {
    return this.stateDb.raw.transaction(() => this.writeLaunchedThread(params, true).recorded).immediate();
  }

  private writeLaunchedThread(
    params: Parameters<SqliteOverlayStore["appendLaunchedThread"]>[0],
    onlyIfMissing = false,
  ): { state: ThreadOverlayState; recorded: boolean } {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const existing = Array.isArray(current.launchedThreadLog)
      ? current.launchedThreadLog
      : [];
    if (onlyIfMissing && existing.some((entry) => entry.id === params.launch.id)) {
      return { state: current, recorded: false };
    }
    const withoutDup = existing.filter((entry) => entry.id !== params.launch.id);
    const nextLog = [
      ...withoutDup,
      params.launch,
    ].sort((left, right) => {
      if (left.occurredAt !== right.occurredAt) {
        return left.occurredAt - right.occurredAt;
      }
      return left.id.localeCompare(right.id);
    });
    const trimmed =
      nextLog.length > MAX_LAUNCHED_THREAD_LOG_ENTRIES
        ? nextLog.slice(nextLog.length - MAX_LAUNCHED_THREAD_LOG_ENTRIES)
        : nextLog;
    if (onlyIfMissing && !trimmed.includes(params.launch)) return { state: current, recorded: false };
    const nextState: ThreadOverlayState = {
      ...current,
      launchedThreadLog: trimmed,
    };
    this.putThread(threadKey, nextState);
    return { state: nextState, recorded: true };
  }

  async appendThreadRewind(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    rewind: ThreadRewindRecord;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    // These entries supplement the provider's old transcript. A rewind
    // invalidates that history; clear it together with recording the marker.
    const nextState: ThreadOverlayState = {
      ...current,
      permissionTransitionLog: undefined,
      messagingBindingTransitionLog: undefined,
      turnFailureLog: undefined,
      questionnaireActivityLog: undefined,
      launchedThreadLog: undefined,
      managedReviewEntries: undefined,
      pendingManagedReviewContextEntryIds: undefined,
      rewindLog: [params.rewind],
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  /** The marker of an undone rewind no longer shows. */
  async markThreadRewindUndone(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    rewindId: string;
    undoneAt: number;
  }): Promise<ThreadOverlayState | undefined> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey);
    if (!current?.rewindLog?.some((entry) => entry.id === params.rewindId)) {
      return current;
    }
    const nextState: ThreadOverlayState = {
      ...current,
      rewindLog: current.rewindLog.map((entry) => entry.id === params.rewindId
        ? { ...entry, undoable: false, undoneAt: params.undoneAt }
        : entry),
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async setThreadModelSettings(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    model?: string;
    reasoningEffort?: string;
    serviceTier?: string;
    fastMode?: boolean;
    cyberAccessProgram?: CyberAccessProgram;
    resetCyberAccess?: true;
    /** A delayed turn acknowledgement must still match the preferences it observed. */
    expectedPreferences?: Pick<ThreadOverlayState,
      "model" | "reasoningEffort" | "serviceTier" | "fastMode" | "cyberAccessProgram" | "modelSettingsManuallyUpdatedAt">;
    modelMigrationRevision?: string;
    modelSettingsManuallyUpdatedAt?: number;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const stored = this.getThread(threadKey);
    const current = stored ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const expected = params.expectedPreferences;
    if (expected && (
      current.modelSettingsManuallyUpdatedAt !== expected.modelSettingsManuallyUpdatedAt
      || current.model !== expected.model || current.reasoningEffort !== expected.reasoningEffort
      || current.serviceTier !== expected.serviceTier || current.fastMode !== expected.fastMode
      || current.cyberAccessProgram !== expected.cyberAccessProgram
    )) return current;
    const reasoningEffortsByModel = {
      ...(current.reasoningEffortsByModel ?? {}),
    };
    if (params.model && params.reasoningEffort) {
      reasoningEffortsByModel[params.model] = params.reasoningEffort;
    }
    const nextState: ThreadOverlayState = {
      ...current,
      model: params.model,
      reasoningEffort: params.reasoningEffort,
      reasoningEffortsByModel:
        Object.keys(reasoningEffortsByModel).length > 0
          ? reasoningEffortsByModel
          : undefined,
      modelMigrationRevision:
        params.modelMigrationRevision ?? current.modelMigrationRevision,
      modelSettingsManuallyUpdatedAt:
        params.modelSettingsManuallyUpdatedAt
        ?? current.modelSettingsManuallyUpdatedAt,
      serviceTier: params.serviceTier,
      fastMode: params.fastMode,
      cyberAccessProgram: params.resetCyberAccess ? undefined : params.cyberAccessProgram ?? current.cyberAccessProgram,
    };
    // Every turn start re-asserts the thread's settings; unchanged ones
    // write nothing. Compared whole, so a field added above is covered.
    if (stored && sameJson(stored, nextState)) {
      return stored;
    }
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async setThreadPrAutoDispatchEnabled(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    enabled: boolean;
  }): Promise<ThreadOverlayState> {
    return this.stateDb.raw.transaction(() => {
      if (params.enabled && this.isThreadArchivedForPrAutomation(params)) {
        throw new Error("Cannot enable Auto-fix for an archived thread.");
      }
      const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
      const current = this.getThread(threadKey) ?? {
        backend: params.backend,
        threadId: params.threadId,
        executionMode: "default" as const,
        extraLinkedDirectories: [],
      };
      const nextState: ThreadOverlayState = {
        ...current,
        prAutoDispatchEnabled: params.enabled,
      };
      this.putThread(threadKey, nextState);
      return nextState;
    }).immediate();
  }

  async syncThreadPrAutoDispatchCandidates(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    prKeys: string[];
    now: number;
  }): Promise<PrAutoDispatchCandidateChange[]> {
    return await this.syncThreadPrAutoDispatchCandidatesBatch({ threads: [params], now: params.now });
  }

  /** Returns the candidate rows it added or removed. */
  async syncThreadPrAutoDispatchCandidatesBatch(params: {
    threads: Array<{ backend: ThreadOverlayState["backend"]; threadId: string; prKeys: string[] }>;
    now: number;
  }): Promise<PrAutoDispatchCandidateChange[]> {
    const readChanges = () => {
      const changes: Array<{ thread: typeof params.threads[number]; add: string[]; remove: string[] }> = [];
      for (let offset = 0; offset < params.threads.length; offset += 500) {
        const batch = params.threads.slice(offset, offset + 500);
        const requested = batch.map((thread, index) => ({ index, backend: thread.backend, threadId: thread.threadId,
          key: encodeThreadIdentityKeyForStorage(buildThreadIdentityKey(thread.backend, thread.threadId)) }));
        // Only eligibility and election membership are inputs. Never parse a
        // full history or pending dispatch prompt to read this one boolean.
        // A locked thread has handed its PRs to another agent, so it stands
        // out of the election as if they were not attached.
        const rows = this.stateDb.raw.prepare(`
          SELECT json_extract(requested.value, '$.index') AS ordinal,
            (json_type(threads.payload, '$.prAutoDispatchEnabled') = 'true'
              AND json_type(threads.payload, '$.lock') IS NULL
              AND json_type(threads.payload, '$.archiveRetentionStartedAt') IS NULL
              AND json_type(threads.payload, '$.archiveTombstonedAt') IS NULL) AS enabled,
            candidates.pr_key
          FROM json_each(?) AS requested
          LEFT JOIN threads ON threads.thread_id = json_extract(requested.value, '$.key')
          LEFT JOIN pr_auto_dispatch_candidates AS candidates
            ON candidates.backend = json_extract(requested.value, '$.backend')
            AND candidates.thread_id = json_extract(requested.value, '$.threadId')
        `).all(JSON.stringify(requested)) as Array<{ ordinal: number; enabled: number | null; pr_key: string | null }>;
        const memberships = batch.map(() => ({ enabled: false, retained: new Set<string>() }));
        for (const row of rows) {
          const membership = memberships[row.ordinal]!;
          membership.enabled = row.enabled === 1;
          if (row.pr_key !== null) membership.retained.add(row.pr_key);
        }
        for (const [index, thread] of batch.entries()) {
          const { enabled, retained } = memberships[index]!;
          const desired = new Set(enabled ? thread.prKeys : []);
          changes.push({ thread, add: [...desired].filter((key) => !retained.has(key)),
            remove: [...retained].filter((key) => !desired.has(key)) });
        }
      }
      return changes;
    };
    // Do not create even an empty transaction for an unchanged owner index.
    if (!readChanges().some((changes) => changes.add.length > 0 || changes.remove.length > 0)) return [];
    const changed: PrAutoDispatchCandidateChange[] = [];
    this.stateDb.raw.transaction(() => {
      const remove = this.stateDb.raw.prepare(
        `DELETE FROM pr_auto_dispatch_candidates WHERE pr_key = ? AND backend = ? AND thread_id = ?`,
      );
      const insert = this.stateDb.raw.prepare(
        `INSERT INTO pr_auto_dispatch_candidates(pr_key, backend, thread_id, eligible_since, updated_at)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT(pr_key, backend, thread_id) DO NOTHING`,
      );
      // Revalidate eligibility and membership inside the write transaction;
      // another process may have changed them after the read-only preflight.
      for (const changes of readChanges()) {
        const { thread } = changes;
        for (const key of changes.remove) remove.run(key, thread.backend, thread.threadId);
        for (const key of changes.add) insert.run(key, thread.backend, thread.threadId, params.now, params.now);
        for (const prKey of [...changes.remove, ...changes.add]) {
          changed.push({ backend: thread.backend, threadId: thread.threadId, prKey });
        }
      }
    })();
    return changed;
  }

  private prAutoDispatchElection(prKey: string) {
    return this.stateDb.raw
      .prepare(
        `SELECT pr_key, backend, thread_id, eligible_since
         FROM pr_auto_dispatch_candidates
         WHERE pr_key = ?
         ORDER BY eligible_since ASC, backend ASC, thread_id ASC`,
      )
      .all(prKey) as Array<{
        backend: ThreadOverlayState["backend"];
        eligible_since: number;
        pr_key: string;
        thread_id: string;
      }>;
  }

  /** Snapshot only. Normal overlay hydration also migrates legacy arrays and
   * looks up pending work. Neither belongs on a routing inspection. */
  readForgeThreads(keys: readonly string[], prKey?: string) {
    const db = this.stateDb.raw;
    const overlays = new Map<string, ThreadOverlayState>();
    const rows = db.prepare("SELECT payload FROM threads WHERE thread_id IN (SELECT value FROM json_each(?))")
      .iterate(JSON.stringify(keys.map(key => encodeThreadIdentityKeyForStorage(key)))) as Iterable<{ payload: string }>;
    for (const row of rows) {
      const overlay = normalizeThreadOverlayState(JSON.parse(row.payload));
      overlays.set(buildThreadIdentityKey(overlay.backend, overlay.threadId), overlay);
    }
    const candidates: string[] = [];
    if (prKey) {
      for (const row of this.prAutoDispatchElection(prKey)) {
        const key = buildThreadIdentityKey(row.backend, row.thread_id);
        if (isPrAutoDispatchCandidateEligible(overlays.get(key))) candidates.push(key);
      }
    }
    return { overlays, candidates };
  }

  async getPrAutoDispatchCandidateWinner(params: {
    prKey: string;
    /** Passes over an eligible thread the caller rules out, such as one whose project narrows Auto-fix. */
    accepts?: (candidate: { backend: ThreadOverlayState["backend"]; threadId: string }) => boolean | Promise<boolean>;
  }): Promise<PrAutoDispatchCandidate | undefined> {
    // Seek from the last checked position after each checkout. A later
    // candidate may have left and rejoined while the checkout was pending.
    // Each get releases its cursor before calling out to the verifier.
    type Position = { backend: ThreadOverlayState["backend"]; thread_id: string; eligible_since: number };
    const select = "SELECT backend, thread_id, eligible_since FROM pr_auto_dispatch_candidates WHERE pr_key = ?";
    const order = " ORDER BY eligible_since, backend, thread_id LIMIT 1";
    const next = (after?: Position) => (after
      ? prepareSqliteRead(this.stateDb.raw, select + " AND (eligible_since, backend, thread_id) > (?, ?, ?)" + order)
        .get(params.prKey, after.eligible_since, after.backend, after.thread_id)
      : prepareSqliteRead(this.stateDb.raw, select + order).get(params.prKey)) as Position | undefined;
    const checked = new Set<string>();
    for (let row = next(); row; row = next(row)) {
      const identity = { backend: row.backend, threadId: row.thread_id };
      const key = buildThreadIdentityKey(identity.backend, identity.threadId);
      // Don't repeatedly verify a thread that churns during its own checkout.
      if (checked.has(key)) continue;
      checked.add(key);
      if (!isPrAutoDispatchCandidateEligible(this.readThreadPayload(key))) continue;
      if (params.accepts) {
        if (!await params.accepts(identity)) continue;
        // Checkout verification can outlive the attachment. A thread that
        // rejoins behind another owner cannot keep its old place in line.
        const current = prepareSqliteRead(this.stateDb.raw, `
          SELECT payload FROM threads WHERE thread_id = ? AND EXISTS (
            SELECT 1 FROM pr_auto_dispatch_candidates
            WHERE pr_key = ? AND backend = ? AND thread_id = ? AND eligible_since = ?
          )
        `).get(encodeThreadIdentityKeyForStorage(key), params.prKey, row.backend, row.thread_id, row.eligible_since) as
          { payload: string } | undefined;
        if (!current || !isPrAutoDispatchCandidateEligible(JSON.parse(current.payload))) continue;
      }
      return { ...identity, eligibleSince: row.eligible_since, prKey: params.prKey };
    }
    return undefined;
  }

  /**
   * Every opted-in thread's Auto-fix candidacy, in election order within
   * each PR: the first row for a PR is the thread Auto-fix wakes. Read-only.
   * For selected-thread reads, return only that thread and its PR winners.
   */
  async listPrAutoDispatchCandidates(thread?: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
  }, accepts?: (thread: { backend: ThreadOverlayState["backend"]; threadId: string }) => boolean): Promise<PrAutoDispatchCandidate[]> {
    type CandidateRow = { backend: ThreadOverlayState["backend"]; eligible_since: number; pr_key: string; thread_id: string };
    const eligibility = new Map<string, boolean>();
    const eligible = (row: CandidateRow): boolean => {
      const key = buildThreadIdentityKey(row.backend, row.thread_id);
      // An election cursor is live here. Hydrating through getThread can
      // write legacy arrays back on the same connection during an upgrade.
      if (!eligibility.has(key)) eligibility.set(key,
        accepts?.({ backend: row.backend, threadId: row.thread_id }) !== false && isPrAutoDispatchCandidateEligible(this.readThreadPayload(key)));
      return eligibility.get(key)!;
    };
    const candidate = (row: CandidateRow): PrAutoDispatchCandidate => ({
      backend: row.backend, eligibleSince: row.eligible_since, prKey: row.pr_key, threadId: row.thread_id,
    });
    if (thread) {
      const own = this.stateDb.raw.prepare(
        `SELECT pr_key, backend, thread_id, eligible_since FROM pr_auto_dispatch_candidates
         WHERE backend = ? AND thread_id = ? ORDER BY pr_key`,
      ).all(thread.backend, thread.threadId) as CandidateRow[];
      const election = this.stateDb.raw.prepare(
        `SELECT pr_key, backend, thread_id, eligible_since FROM pr_auto_dispatch_candidates
         WHERE pr_key = ? ORDER BY eligible_since, backend, thread_id`,
      );
      const candidates: PrAutoDispatchCandidate[] = [];
      for (const row of own) {
        let winner: CandidateRow | undefined;
        for (const competitor of election.iterate(row.pr_key) as Iterable<CandidateRow>) {
          if (!eligible(competitor)) continue;
          winner = competitor;
          candidates.push(candidate(competitor));
          break;
        }
        if (eligible(row) && (winner?.backend !== row.backend || winner.thread_id !== row.thread_id)) {
          candidates.push(candidate(row));
        }
      }
      return candidates;
    }
    const candidates: PrAutoDispatchCandidate[] = [];
    const rows = this.stateDb.raw.prepare(
      `SELECT pr_key, backend, thread_id, eligible_since FROM pr_auto_dispatch_candidates
       ORDER BY pr_key, eligible_since, backend, thread_id`,
    ).iterate() as Iterable<CandidateRow>;
    for (const row of rows) if (eligible(row)) candidates.push(candidate(row));
    return candidates;
  }

  async resetThreadPrAutoDispatchForOperator(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
  }): Promise<boolean> {
    const reset = this.stateDb.raw.transaction(() => {
      // A toggle off -> on is an explicit operator request to retry. Keep a
      // genuinely in-flight claim so another turn cannot launch alongside it,
      // but clear completed/failed/cancelled claims and the finite incident
      // budget so the current provider condition can be scheduled again.
      const claims = this.stateDb.raw
        .prepare(
          `DELETE FROM pr_auto_dispatch_claims
           WHERE backend = ? AND thread_id = ? AND status != 'dispatching'
             AND json_extract(payload, '$.conflictWorkspace') IS NULL`,
        )
        .run(params.backend, params.threadId);
      const incidents = this.stateDb.raw
        .prepare(
          `DELETE FROM pr_auto_dispatch_incidents
           WHERE backend = ? AND thread_id = ?`,
        )
        .run(params.backend, params.threadId);
      return claims.changes > 0 || incidents.changes > 0;
    });
    return reset();
  }

  async hasPrAutoFixFingerprintBlockingSchedule(params: {
    prKey: string;
    fingerprint: string;
    operatorInitiated?: boolean;
  }): Promise<boolean> {
    return this.stateDb.raw.prepare(
      `SELECT 1 FROM pr_auto_dispatch_claims
       WHERE pr_key = ? AND fingerprint = ?
         AND (status = 'dispatched' OR (status IN ('cancelled', 'failed') AND ? = 1))`,
    ).get(params.prKey, params.fingerprint, params.operatorInitiated ? 0 : 1) !== undefined;
  }

  async scheduleThreadPrAutoDispatch(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    pending: ThreadPrAutoDispatchPending;
    prompt: string;
    maxAttempts: number;
    allowCancelledRearm?: boolean;
    freshConflict?: boolean;
  }): Promise<PrAutoDispatchScheduleResult> {
    const schedule = this.stateDb.raw.transaction((): PrAutoDispatchScheduleResult => {
      const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
      const current = this.getThread(threadKey);
      if (current?.prAutoDispatchEnabled !== true || this.isThreadArchivedForPrAutomation(params)) {
        return { status: "disabled" };
      }

      const duplicate = this.stateDb.raw
        .prepare(
          `SELECT backend, thread_id, pr_key, status, payload
           FROM pr_auto_dispatch_claims
           WHERE pr_key = ? AND fingerprint = ?`,
        )
        .get(
          params.pending.prKey,
          params.pending.fingerprint,
        ) as (PrAutoDispatchClaimRow & {
          backend: ThreadOverlayState["backend"];
          thread_id: string;
        }) | undefined;
      if (duplicate) {
        const previous = parsePrAutoDispatchPendingRecord(duplicate.payload);
        if (previous?.conflictWorkspace && duplicate.status !== "pending") {
          return { status: "duplicate" };
        }
        if (
          duplicate.status === "deferred"
          || (
            params.allowCancelledRearm
            && ["cancelled", "resolved", "superseded", "failed"].includes(duplicate.status)
          )
        ) {
          this.stateDb.raw
            .prepare(
              `DELETE FROM pr_auto_dispatch_claims
               WHERE pr_key = ? AND fingerprint = ?`,
            )
            .run(
              params.pending.prKey,
              params.pending.fingerprint,
            );
        } else {
          const record = parsePrAutoDispatchPendingRecord(duplicate.payload);
          const sameThread =
            duplicate.backend === params.backend
            && duplicate.thread_id === params.threadId;
          return {
            status:
              sameThread && duplicate.status === "pending"
                ? "pending"
                : "duplicate",
            ...(sameThread && duplicate.status === "pending" && record
              ? { pending: record.pending }
              : {}),
          };
        }
      }

      const incident = this.readPrAutoDispatchIncident({
        backend: params.backend,
        threadId: params.threadId,
        prKey: params.pending.prKey,
      });
      const activeClaim = this.stateDb.raw
        .prepare(
          `SELECT pr_key, status, payload
           FROM pr_auto_dispatch_claims
           WHERE backend = ? AND thread_id = ?
             AND status IN ('pending', 'dispatching')
           LIMIT 1`,
        )
        .get(params.backend, params.threadId) as PrAutoDispatchClaimRow | undefined;
      if (activeClaim) {
        const activeRecord = parsePrAutoDispatchPendingRecord(activeClaim.payload);
        if (activeClaim.pr_key !== params.pending.prKey) {
          return {
            status: "pending",
            ...(activeRecord ? { pending: activeRecord.pending } : {}),
          };
        }
        if (activeClaim.status === "dispatching") {
          return { status: "pending" };
        }
      }
      // A kind the spent attempts never targeted is a new problem. The usual
      // case is main moving under a PR whose CI repairs ran out: the merge
      // conflict gets its own attempts instead of inheriting the exhausted
      // count. Kinds leave the incident only when they definitively resolve.
      const incidentKinds = parsePrAutoDispatchKinds(incident?.active_kinds ?? "[]");
      const addsKind = params.pending.eventKinds.some(
        (kind) => !incidentKinds.includes(kind),
      );
      // A workflow fingerprint also identifies the exact rebase target.
      // Duplicates were excluded above, so this is a new conflict state.
      const attemptCount = addsKind || params.freshConflict ? 0 : (incident?.attempt_count ?? 0);
      // A dispatching claim reserves an attempt until submission returns.
      // Observe its ownership before reporting a limit that a busy or failed
      // submission may still refund.
      if (attemptCount >= params.maxAttempts) {
        return { status: "attempt-limit" };
      }
      if (activeClaim) {
        this.stateDb.raw
          .prepare(
            `UPDATE pr_auto_dispatch_claims
             SET status = 'superseded', updated_at = ?
             WHERE backend = ? AND thread_id = ? AND status = 'pending'`,
          )
          .run(
            params.pending.createdAt,
            params.backend,
            params.threadId,
          );
      }

      const payload = JSON.stringify({
        pending: params.pending,
        prompt: params.prompt,
      } satisfies PrAutoDispatchPendingRecord);
      const inserted = this.stateDb.raw
        .prepare(
          `INSERT OR IGNORE INTO pr_auto_dispatch_claims(
             backend, thread_id, pr_key, fingerprint, status,
             scheduled_at, created_at, updated_at, payload
           ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
        )
        .run(
          params.backend,
          params.threadId,
          params.pending.prKey,
          params.pending.fingerprint,
          params.pending.scheduledAt,
          params.pending.createdAt,
          params.pending.createdAt,
          payload,
        );
      if (inserted.changes === 0) {
        return { status: "duplicate" };
      }

      const activeKinds = [
        ...new Set([
          ...incidentKinds,
          ...params.pending.eventKinds,
        ]),
      ];
      this.stateDb.raw
        .prepare(
          `INSERT INTO pr_auto_dispatch_incidents(
             backend, thread_id, pr_key, attempt_count, active_kinds, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(backend, thread_id, pr_key) DO UPDATE SET
             attempt_count = excluded.attempt_count,
             active_kinds = excluded.active_kinds,
             updated_at = excluded.updated_at`,
        )
        .run(
          params.backend,
          params.threadId,
          params.pending.prKey,
          attemptCount,
          JSON.stringify(activeKinds),
          params.pending.createdAt,
        );
      return { status: "scheduled", pending: params.pending };
    });
    return schedule.immediate();
  }

  async beginThreadPrAutoDispatch(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    fingerprint: string;
    leaseExpiresAt: number;
    maxAttempts: number;
    now: number;
    ownerId: string;
  }): Promise<
    | { status: "ready"; attemptCount: number; record: PrAutoDispatchPendingRecord }
    | { status: "disabled" | "locked" | "stale" | "attempt-limit" }
  > {
    const begin = this.stateDb.raw.transaction(() => {
      const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
      const thread = this.getThread(threadKey);
      if (thread?.prAutoDispatchEnabled !== true || this.isThreadArchivedForPrAutomation(params)) {
        return { status: "disabled" as const };
      }
      // Checked before the claim moves, so a locked thread spends no attempt.
      if (thread.lock) {
        return { status: "locked" as const };
      }
      const claim = this.stateDb.raw
        .prepare(
          `SELECT pr_key, status, payload
           FROM pr_auto_dispatch_claims
           WHERE backend = ? AND thread_id = ? AND fingerprint = ?`,
        )
        .get(
          params.backend,
          params.threadId,
          params.fingerprint,
        ) as PrAutoDispatchClaimRow | undefined;
      const record = claim
        ? parsePrAutoDispatchPendingRecord(claim.payload)
        : undefined;
      if (!claim || claim.status !== "pending" || !record) {
        return { status: "stale" as const };
      }
      const incident = this.readPrAutoDispatchIncident({
        backend: params.backend,
        threadId: params.threadId,
        prKey: claim.pr_key,
      });
      if ((incident?.attempt_count ?? 0) >= params.maxAttempts) {
        this.updatePrAutoDispatchClaimStatus({
          ...params,
          status: "attempt-limit",
        });
        return { status: "attempt-limit" as const };
      }
      const updated = this.stateDb.raw
        .prepare(
          `UPDATE pr_auto_dispatch_claims
           SET status = 'dispatching', updated_at = ?, payload = ?
           WHERE backend = ? AND thread_id = ? AND fingerprint = ?
             AND status = 'pending'`,
        )
        .run(
          params.now,
          JSON.stringify({
            ...record,
            dispatchLease: {
              expiresAt: params.leaseExpiresAt,
              ownerId: params.ownerId,
            },
          } satisfies PrAutoDispatchPendingRecord),
          params.backend,
          params.threadId,
          params.fingerprint,
        );
      if (updated.changes === 0) {
        return { status: "stale" as const };
      }
      const attemptCount = (incident?.attempt_count ?? 0) + 1;
      this.stateDb.raw
        .prepare(
          `UPDATE pr_auto_dispatch_incidents
           SET attempt_count = ?, updated_at = ?
           WHERE backend = ? AND thread_id = ? AND pr_key = ?`,
        )
        .run(
          attemptCount,
          params.now,
          params.backend,
          params.threadId,
          claim.pr_key,
        );
      return { status: "ready" as const, attemptCount, record };
    });
    return begin.immediate();
  }

  /** Observe refill and the durable pause flag without advancing the budget row. */
  async peekPrAutoDispatchBudgetStatus(params: {
    config: PrAutoDispatchBudgetConfig;
    now: number;
  }): Promise<PrAutoDispatchBudgetStatus> {
    return this.toPrAutoDispatchBudgetStatus({
      budget: this.readPrAutoDispatchBudget(params),
      config: params.config,
    });
  }

  async getPrAutoDispatchBudgetStatus(params: {
    config: PrAutoDispatchBudgetConfig;
    now: number;
  }): Promise<PrAutoDispatchBudgetStatus> {
    const read = this.stateDb.raw.transaction(() => {
      const budget = this.readPrAutoDispatchBudget({
        config: params.config,
        now: params.now,
      });
      this.writePrAutoDispatchBudget({ budget, now: params.now });
      return this.toPrAutoDispatchBudgetStatus({
        budget,
        config: params.config,
      });
    });
    return read.immediate();
  }

  async resumePrAutoDispatchBudget(params: {
    config: PrAutoDispatchBudgetConfig;
    now: number;
  }): Promise<PrAutoDispatchBudgetStatus> {
    const resume = this.stateDb.raw.transaction(() => {
      const budget = this.readPrAutoDispatchBudget({
        config: params.config,
        now: params.now,
      });
      budget.pausedAt = undefined;
      this.writePrAutoDispatchBudget({ budget, now: params.now });
      return this.toPrAutoDispatchBudgetStatus({
        budget,
        config: params.config,
      });
    });
    return resume.immediate();
  }

  async reserveThreadPrAutoDispatchBudget(params: {
    backend: ThreadOverlayState["backend"];
    config: PrAutoDispatchBudgetConfig;
    fingerprint: string;
    now: number;
    ownerId: string;
    threadId: string;
  }): Promise<PrAutoDispatchBudgetReservationResult> {
    const reserve = this.stateDb.raw.transaction((): PrAutoDispatchBudgetReservationResult => {
      const claim = this.stateDb.raw
        .prepare(
          `SELECT status, payload
           FROM pr_auto_dispatch_claims
           WHERE backend = ? AND thread_id = ? AND fingerprint = ?`,
        )
        .get(
          params.backend,
          params.threadId,
          params.fingerprint,
        ) as Pick<PrAutoDispatchClaimRow, "status" | "payload"> | undefined;
      const record = claim
        ? parsePrAutoDispatchPendingRecord(claim.payload)
        : undefined;
      const budget = this.readPrAutoDispatchBudget({
        config: params.config,
        now: params.now,
      });
      const status = this.toPrAutoDispatchBudgetStatus({
        budget,
        config: params.config,
      });
      if (
        !claim
        || claim.status !== "dispatching"
        || !record
        || record.dispatchLease?.ownerId !== params.ownerId
      ) {
        return { budget: status, status: "stale" };
      }
      if (budget.pausedAt !== undefined) {
        this.writePrAutoDispatchBudget({ budget, now: params.now });
        return {
          budget: this.toPrAutoDispatchBudgetStatus({
            budget,
            config: params.config,
          }),
          status: "paused",
        };
      }
      const existingReservation = this.stateDb.raw
        .prepare(
          `SELECT reserved_at
           FROM pr_auto_dispatch_budget_reservations
           WHERE backend = ? AND thread_id = ? AND fingerprint = ?`,
        )
        .get(
          params.backend,
          params.threadId,
          params.fingerprint,
        ) as PrAutoDispatchBudgetReservationRow | undefined;
      if (existingReservation) {
        this.writePrAutoDispatchBudget({ budget, now: params.now });
        return {
          budget: this.toPrAutoDispatchBudgetStatus({
            budget,
            config: params.config,
          }),
          status: "stale",
        };
      }
      if (budget.tokens < 1) {
        const activeReservations = this.stateDb.raw
          .prepare(
            `SELECT COUNT(*) AS count
             FROM pr_auto_dispatch_budget_reservations`,
          )
          .get() as { count: number };
        if (
          params.config.pauseWhenEmpty
          && activeReservations.count === 0
          && budget.pausedAt === undefined
        ) {
          budget.pausedAt = params.now;
        }
        this.writePrAutoDispatchBudget({ budget, now: params.now });
        return {
          budget: this.toPrAutoDispatchBudgetStatus({
            budget,
            config: params.config,
          }),
          status: budget.pausedAt !== undefined ? "paused" : "empty",
        };
      }
      budget.tokens -= 1;
      this.writePrAutoDispatchBudget({ budget, now: params.now });
      this.stateDb.raw
        .prepare(
          `INSERT INTO pr_auto_dispatch_budget_reservations(
             backend, thread_id, fingerprint, reserved_at
           ) VALUES (?, ?, ?, ?)`,
        )
        .run(
          params.backend,
          params.threadId,
          params.fingerprint,
          params.now,
        );
      return {
        budget: this.toPrAutoDispatchBudgetStatus({
          budget,
          config: params.config,
        }),
        status: "reserved",
      };
    });
    return reserve.immediate();
  }

  async rejectThreadPrAutoDispatchForBudget(params: {
    backend: ThreadOverlayState["backend"];
    fingerprint: string;
    now: number;
    ownerId: string;
    threadId: string;
  }): Promise<boolean> {
    const reject = this.stateDb.raw.transaction(() => {
      const claim = this.stateDb.raw
        .prepare(
          `SELECT pr_key, status, payload
           FROM pr_auto_dispatch_claims
           WHERE backend = ? AND thread_id = ? AND fingerprint = ?`,
        )
        .get(
          params.backend,
          params.threadId,
          params.fingerprint,
        ) as PrAutoDispatchClaimRow | undefined;
      const record = claim
        ? parsePrAutoDispatchPendingRecord(claim.payload)
        : undefined;
      if (
        !claim
        || claim.status !== "dispatching"
        || !record
        || record.dispatchLease?.ownerId !== params.ownerId
      ) {
        return false;
      }
      const updated = this.stateDb.raw
        .prepare(
          `UPDATE pr_auto_dispatch_claims
           SET status = 'budget-exhausted', updated_at = ?, payload = ?
           WHERE backend = ? AND thread_id = ? AND fingerprint = ?
             AND status = 'dispatching'`,
        )
        .run(
          params.now,
          JSON.stringify(clearPrAutoDispatchLease(record)),
          params.backend,
          params.threadId,
          params.fingerprint,
        );
      if (updated.changes === 0) {
        return false;
      }
      this.stateDb.raw
        .prepare(
          `UPDATE pr_auto_dispatch_incidents
           SET attempt_count = MAX(0, attempt_count - 1), updated_at = ?
           WHERE backend = ? AND thread_id = ? AND pr_key = ?`,
        )
        .run(
          params.now,
          params.backend,
          params.threadId,
          claim.pr_key,
        );
      return true;
    });
    return reject.immediate();
  }

  async getThreadPrAutoDispatchLease(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    fingerprint: string;
  }): Promise<PrAutoDispatchPendingRecord["dispatchLease"]> {
    const row = this.stateDb.raw.prepare(
      `SELECT payload FROM pr_auto_dispatch_claims
       WHERE backend = ? AND thread_id = ? AND fingerprint = ? AND status = 'dispatching'`,
    ).get(params.backend, params.threadId, params.fingerprint) as { payload: string } | undefined;
    return row ? parsePrAutoDispatchPendingRecord(row.payload)?.dispatchLease : undefined;
  }

  // The existing PR/fingerprint row is the durable at-most-once marker.
  // One statement owns the branch across profile connections. Only active
  // dispatches compete, so a completed run never blocks a new base tip.
  async claimMergeConflictWorkflow(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    fingerprint: string;
    ownerId: string;
    workspace: string;
  }): Promise<boolean> {
    return this.stateDb.raw.prepare(
      `UPDATE pr_auto_dispatch_claims
       SET payload = json_set(payload, '$.conflictWorkspace', ?)
       WHERE backend = ? AND thread_id = ? AND fingerprint = ?
         AND status = 'dispatching'
         AND json_extract(payload, '$.dispatchLease.ownerId') = ?
         AND json_extract(payload, '$.conflictWorkspace') IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM pr_auto_dispatch_claims
           WHERE status = 'dispatching' AND json_extract(payload, '$.conflictWorkspace') = ?
         )`,
    ).run(params.workspace, params.backend, params.threadId, params.fingerprint,
      params.ownerId, params.workspace).changes === 1;
  }

  async refundThreadPrAutoDispatch(params: {
    conflictFailure?: string;
    releaseWorkspace?: boolean;
    backend: ThreadOverlayState["backend"];
    budgetConfig: PrAutoDispatchBudgetConfig;
    threadId: string;
    fingerprint: string;
    ownerId: string;
    next: { status: "pending"; scheduledAt: number } | { status: "deferred" };
    now: number;
  }): Promise<PrAutoDispatchRefundResult | undefined> {
    const refund = this.stateDb.raw.transaction((): PrAutoDispatchRefundResult | undefined => {
      const claim = this.stateDb.raw
        .prepare(
          `SELECT pr_key, status, payload
           FROM pr_auto_dispatch_claims
           WHERE backend = ? AND thread_id = ? AND fingerprint = ?`,
        )
        .get(
          params.backend,
          params.threadId,
          params.fingerprint,
        ) as PrAutoDispatchClaimRow | undefined;
      const record = claim
        ? parsePrAutoDispatchPendingRecord(claim.payload)
        : undefined;
      if (!claim || claim.status !== "dispatching" || !record) {
        return undefined;
      }
      if (record.dispatchLease?.ownerId !== params.ownerId) {
        return undefined;
      }
      const thread = this.getThread(buildThreadIdentityKey(params.backend, params.threadId));
      const retired = thread?.prAutoDispatchEnabled !== true || this.isThreadArchivedForPrAutomation(params);
      const pending = params.next.status === "pending"
        ? { ...record.pending, scheduledAt: params.next.scheduledAt }
        : record.pending;
      const pendingRecord = clearPrAutoDispatchLease({
        ...record,
        pending,
        ...(params.conflictFailure ? { conflictFailure: params.conflictFailure } : {}),
        ...(params.releaseWorkspace ? { conflictWorkspace: undefined } : {}),
      });
      this.stateDb.raw
        .prepare(
          `UPDATE pr_auto_dispatch_claims
           SET status = ?, scheduled_at = ?, updated_at = ?, payload = ?
           WHERE backend = ? AND thread_id = ? AND fingerprint = ?
             AND status = 'dispatching'`,
        )
        .run(
          retired ? "cancelled" : params.next.status,
          pending.scheduledAt,
          params.now,
          JSON.stringify(pendingRecord),
          params.backend,
          params.threadId,
          params.fingerprint,
        );
      this.stateDb.raw
        .prepare(
          `UPDATE pr_auto_dispatch_incidents
           SET attempt_count = MAX(0, attempt_count - 1), updated_at = ?
           WHERE backend = ? AND thread_id = ? AND pr_key = ?`,
        )
        .run(
          params.now,
          params.backend,
          params.threadId,
          claim.pr_key,
        );
      this.refundPrAutoDispatchBudgetReservation({
        backend: params.backend,
        config: params.budgetConfig,
        fingerprint: params.fingerprint,
        now: params.now,
        threadId: params.threadId,
      });
      if (retired) return { status: "cancelled" };
      return params.next.status === "pending" ? { status: "pending", pending } : { status: "deferred" };
    });
    return refund.immediate();
  }

  async renewThreadPrAutoDispatchLease(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    fingerprint: string;
    leaseExpiresAt: number;
    now: number;
    ownerId: string;
  }): Promise<boolean> {
    const renew = this.stateDb.raw.transaction(() => {
      const claim = this.stateDb.raw
        .prepare(
          `SELECT pr_key, status, payload
           FROM pr_auto_dispatch_claims
           WHERE backend = ? AND thread_id = ? AND fingerprint = ?`,
        )
        .get(
          params.backend,
          params.threadId,
          params.fingerprint,
        ) as PrAutoDispatchClaimRow | undefined;
      const record = claim
        ? parsePrAutoDispatchPendingRecord(claim.payload)
        : undefined;
      if (
        !claim
        || claim.status !== "dispatching"
        || !record
        || record.dispatchLease?.ownerId !== params.ownerId
        || record.dispatchLease.expiresAt <= params.now
      ) {
        return false;
      }
      const result = this.stateDb.raw
        .prepare(
          `UPDATE pr_auto_dispatch_claims
           SET updated_at = ?, payload = ?
           WHERE backend = ? AND thread_id = ? AND fingerprint = ?
             AND status = 'dispatching'`,
        )
        .run(
          params.now,
          JSON.stringify({
            ...record,
            dispatchLease: {
              expiresAt: params.leaseExpiresAt,
              ownerId: params.ownerId,
            },
          } satisfies PrAutoDispatchPendingRecord),
          params.backend,
          params.threadId,
          params.fingerprint,
        );
      return result.changes > 0;
    });
    return renew();
  }

  async finishThreadPrAutoDispatch(params: {
    backend: ThreadOverlayState["backend"];
    budgetConfig: PrAutoDispatchBudgetConfig;
    threadId: string;
    fingerprint: string;
    ownerId: string;
    refundBudgetReservation?: boolean;
    status: "dispatched" | "failed";
    now: number;
  }): Promise<PrAutoDispatchBudgetCompletionResult | undefined> {
    const finish = this.stateDb.raw.transaction((): PrAutoDispatchBudgetCompletionResult | undefined => {
      const claim = this.stateDb.raw
        .prepare(
          `SELECT pr_key, status, payload
           FROM pr_auto_dispatch_claims
           WHERE backend = ? AND thread_id = ? AND fingerprint = ?`,
        )
        .get(
          params.backend,
          params.threadId,
          params.fingerprint,
        ) as PrAutoDispatchClaimRow | undefined;
      const record = claim
        ? parsePrAutoDispatchPendingRecord(claim.payload)
        : undefined;
      if (
        !claim
        || claim.status !== "dispatching"
        || !record
        || record.dispatchLease?.ownerId !== params.ownerId
      ) {
        return undefined;
      }
      const budget = params.refundBudgetReservation
        ? this.refundPrAutoDispatchBudgetReservation({
            backend: params.backend,
            config: params.budgetConfig,
            fingerprint: params.fingerprint,
            now: params.now,
            threadId: params.threadId,
          })
        : this.readPrAutoDispatchBudget({
            config: params.budgetConfig,
            now: params.now,
          });
      if (!params.refundBudgetReservation) {
        this.stateDb.raw
          .prepare(
            `DELETE FROM pr_auto_dispatch_budget_reservations
             WHERE backend = ? AND thread_id = ? AND fingerprint = ?`,
          )
          .run(
            params.backend,
            params.threadId,
            params.fingerprint,
          );
      }
      const pausedNow =
        params.status === "dispatched"
        && params.budgetConfig.pauseWhenEmpty
        && budget.tokens < 1
        && budget.pausedAt === undefined;
      if (pausedNow) {
        budget.pausedAt = params.now;
      }
      this.writePrAutoDispatchBudget({ budget, now: params.now });
      this.stateDb.raw
        .prepare(
          `UPDATE pr_auto_dispatch_claims
           SET status = ?, updated_at = ?, payload = ?
           WHERE backend = ? AND thread_id = ? AND fingerprint = ?
             AND status = 'dispatching'`,
        )
        .run(
          params.status,
          params.now,
          JSON.stringify(clearPrAutoDispatchLease(record)),
          params.backend,
          params.threadId,
          params.fingerprint,
        );
      if (params.status === "failed") {
        // Beginning a dispatch reserves an incident attempt. A rejected
        // submission never started a repair turn, so refund that reservation
        // together with the shared budget, under the same owner check.
        this.stateDb.raw
          .prepare(
            `UPDATE pr_auto_dispatch_incidents
             SET attempt_count = MAX(0, attempt_count - 1), updated_at = ?
             WHERE backend = ? AND thread_id = ? AND pr_key = ?`,
          )
          .run(params.now, params.backend, params.threadId, claim.pr_key);
      }
      return {
        budget: this.toPrAutoDispatchBudgetStatus({
          budget,
          config: params.budgetConfig,
        }),
        pausedNow,
      };
    });
    return finish.immediate();
  }

  async cancelThreadPrAutoDispatch(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    fingerprint: string;
    now?: number;
    status?: "cancelled" | "deferred" | "resolved" | "superseded";
  }): Promise<boolean> {
    const result = this.stateDb.raw
      .prepare(
        `UPDATE pr_auto_dispatch_claims
         SET status = ?, updated_at = ?
         WHERE backend = ? AND thread_id = ? AND fingerprint = ?
           AND status = 'pending'`,
      )
      .run(
        params.status ?? "cancelled",
        params.now ?? Date.now(),
        params.backend,
        params.threadId,
        params.fingerprint,
      );
    return result.changes > 0;
  }

  async cancelPendingThreadPrAutoDispatchForPr(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    prKey: string;
    now: number;
  }): Promise<boolean> {
    const result = this.stateDb.raw
      .prepare(
        `UPDATE pr_auto_dispatch_claims
         SET status = 'superseded', updated_at = ?
         WHERE backend = ? AND thread_id = ? AND pr_key = ?
           AND status = 'pending'`,
      )
      .run(params.now, params.backend, params.threadId, params.prKey);
    return result.changes > 0;
  }

  async resolveThreadPrAutoDispatchIncident(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    prKey: string;
    resolvedKinds: ThreadPrAutoDispatchEventKind[];
    now: number;
  }): Promise<void> {
    if (params.resolvedKinds.length === 0) return;
    const resolve = this.stateDb.raw.transaction(() => {
      const incident = this.readPrAutoDispatchIncident(params);
      if (!incident) return;
      const resolved = new Set(params.resolvedKinds);
      const previousKinds = parsePrAutoDispatchKinds(incident.active_kinds);
      const activeKinds = previousKinds.filter((kind) => !resolved.has(kind));
      // A fresh check may resolve a different kind than this incident owns.
      // Repeated lookup/poll observations must not rewrite an unchanged incident.
      if (activeKinds.length > 0 && activeKinds.length === previousKinds.length) return;
      if (activeKinds.length === 0) {
        this.stateDb.raw
          .prepare(
            `DELETE FROM pr_auto_dispatch_incidents
             WHERE backend = ? AND thread_id = ? AND pr_key = ?`,
          )
          .run(params.backend, params.threadId, params.prKey);
        return;
      }
      this.stateDb.raw
        .prepare(
          `UPDATE pr_auto_dispatch_incidents
           SET active_kinds = ?, updated_at = ?
           WHERE backend = ? AND thread_id = ? AND pr_key = ?`,
        )
        .run(
          JSON.stringify(activeKinds),
          params.now,
          params.backend,
          params.threadId,
          params.prKey,
        );
    });
    resolve();
  }

  async getThreadPrAutoDispatchPending(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
  }): Promise<PrAutoDispatchPendingRecord | undefined> {
    return this.readThreadPrAutoDispatchPending(params);
  }

  async listPendingThreadPrAutoDispatches(): Promise<Array<
    PrAutoDispatchPendingRecord & {
      backend: ThreadOverlayState["backend"];
      threadId: string;
    }
  >> {
    const rows = this.stateDb.raw
      .prepare(
        `SELECT backend, thread_id, payload
         FROM pr_auto_dispatch_claims
         WHERE status = 'pending'
         ORDER BY scheduled_at ASC`,
      )
      .all() as Array<{ backend: ThreadOverlayState["backend"]; thread_id: string; payload: string }>;
    return rows.flatMap((row) => {
      const record = parsePrAutoDispatchPendingRecord(row.payload);
      return record
        ? [{ ...record, backend: row.backend, threadId: row.thread_id }]
        : [];
    });
  }

  async recoverOrphanedThreadPrAutoDispatches(params: {
    budgetConfig: PrAutoDispatchBudgetConfig;
    now: number;
    scheduledAt: number;
  }): Promise<PrAutoDispatchRecoveryResult> {
    const recover = this.stateDb.raw.transaction((): PrAutoDispatchRecoveryResult => {
      const rows = this.stateDb.raw
        .prepare(
          `SELECT backend, thread_id, pr_key, fingerprint, payload
           FROM pr_auto_dispatch_claims
           WHERE status = 'dispatching'`,
        )
        .all() as Array<{
          backend: ThreadOverlayState["backend"];
          fingerprint: string;
          payload: string;
          pr_key: string;
          thread_id: string;
        }>;
      let nextLeaseExpiresAt: number | undefined;
      let recoveredCount = 0;
      for (const row of rows) {
        const record = parsePrAutoDispatchPendingRecord(row.payload);
        const leaseExpiresAt = record?.dispatchLease?.expiresAt;
        if (leaseExpiresAt !== undefined && leaseExpiresAt > params.now) {
          nextLeaseExpiresAt = nextLeaseExpiresAt === undefined
            ? leaseExpiresAt
            : Math.min(nextLeaseExpiresAt, leaseExpiresAt);
          continue;
        }
        if (!record) {
          continue;
        }
        const pending = { ...record.pending, scheduledAt: params.scheduledAt };
        const updated = this.stateDb.raw
          .prepare(
            `UPDATE pr_auto_dispatch_claims
             SET status = 'pending', scheduled_at = ?, updated_at = ?, payload = ?
             WHERE backend = ? AND thread_id = ? AND fingerprint = ?
               AND status = 'dispatching'`,
          )
          .run(
            params.scheduledAt,
            params.now,
            JSON.stringify(clearPrAutoDispatchLease({ ...record, pending })),
            row.backend,
            row.thread_id,
            row.fingerprint,
          );
        if (updated.changes === 0) {
          continue;
        }
        this.refundPrAutoDispatchBudgetReservation({
          backend: row.backend,
          config: params.budgetConfig,
          fingerprint: row.fingerprint,
          now: params.now,
          threadId: row.thread_id,
        });
        recoveredCount += 1;
        this.stateDb.raw
          .prepare(
            `UPDATE pr_auto_dispatch_incidents
             SET attempt_count = MAX(0, attempt_count - 1), updated_at = ?
             WHERE backend = ? AND thread_id = ? AND pr_key = ?`,
          )
          .run(params.now, row.backend, row.thread_id, row.pr_key);
      }
      return {
        ...(nextLeaseExpiresAt !== undefined ? { nextLeaseExpiresAt } : {}),
        recoveredCount,
      };
    });
    return recover.immediate();
  }

  async getThreadPrAutoDispatchAttemptCount(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    prKey: string;
  }): Promise<number> {
    return this.readPrAutoDispatchIncident(params)?.attempt_count ?? 0;
  }

  async registerThreadPrStatusWatch(params: {
    watch: ThreadPullRequestWatchSummary;
    now: number;
  }): Promise<PrStatusWatchRegistrationResult> {
    const headSha = prStatusWatchColumnHeadSha(params.watch);
    const register = this.stateDb.raw.transaction(() => {
      if (this.isThreadArchivedForPrAutomation(params.watch)) {
        throw new Error("Cannot watch pull requests for an archived thread.");
      }
      const inserted = this.stateDb.raw
        .prepare(
          `INSERT OR IGNORE INTO pr_status_watches(
             watch_id, backend, thread_id, pr_key, head_sha,
             notify_on_success, notify_on_failure,
             notify_on_merged, notify_on_closed, status, attempt_count,
             lease_owner, lease_expires_at, created_at, updated_at, payload
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'watching', 0, NULL, NULL, ?, ?, ?)`,
        )
        .run(
          params.watch.watchId,
          params.watch.backend,
          params.watch.threadId,
          params.watch.prKey,
          headSha,
          params.watch.notifyOn.includes("success") ? 1 : 0,
          params.watch.notifyOn.includes("failure") ? 1 : 0,
          params.watch.notifyOn.includes("merged") ? 1 : 0,
          params.watch.notifyOn.includes("closed") ? 1 : 0,
          params.watch.createdAt,
          params.now,
          JSON.stringify(params.watch),
        );
      if (inserted.changes > 0) {
        return { status: "watching", existed: false, watch: params.watch } as const;
      }
      const duplicate = this.stateDb.raw
        .prepare(
          `SELECT payload
           FROM pr_status_watches
           WHERE backend = ? AND thread_id = ? AND pr_key = ? AND head_sha = ?
             AND status IN ('watching', 'dispatching')
           LIMIT 1`,
        )
        .get(
          params.watch.backend,
          params.watch.threadId,
          params.watch.prKey,
          headSha,
        ) as { payload: string } | undefined;
      const existing = duplicate
        ? parsePrStatusWatchSummary(duplicate.payload)
        : undefined;
      if (existing) {
        const notifyOn = [
          ...new Set([...existing.notifyOn, ...params.watch.notifyOn]),
        ];
        // A newer baseline replaces an older or missing one, so a call made
        // after a re-run cannot be woken by the outcome the re-run replaced.
        const baseline = params.watch.baseline
          && (
            !existing.baseline
            || params.watch.baseline.observedAt > existing.baseline.observedAt
          )
          ? params.watch.baseline
          : existing.baseline;
        const merged: ThreadPullRequestWatchSummary = {
          ...existing,
          notifyOn,
          failureHandledByAutoFix:
            existing.failureHandledByAutoFix
            && params.watch.failureHandledByAutoFix,
          // A later re-run's attempt replaces the one the watch waited for.
          ...(params.watch.runAttempt !== undefined
            ? { runAttempt: params.watch.runAttempt }
            : {}),
          ...(params.watch.runId !== undefined ? { runId: params.watch.runId } : {}),
          ...(baseline ? { baseline } : {}),
          // One wake answers every requester, so it may carry no more
          // authority than the narrowest of them.
          ...mergeCausalMessagingContext([existing, params.watch]),
        };
        this.stateDb.raw
          .prepare(
            `UPDATE pr_status_watches
             SET notify_on_success = ?, notify_on_failure = ?,
                 notify_on_merged = ?, notify_on_closed = ?,
                 updated_at = ?, payload = ?
             WHERE watch_id = ? AND status IN ('watching', 'dispatching')`,
          )
          .run(
            notifyOn.includes("success") ? 1 : 0,
            notifyOn.includes("failure") ? 1 : 0,
            notifyOn.includes("merged") ? 1 : 0,
            notifyOn.includes("closed") ? 1 : 0,
            params.now,
            JSON.stringify(merged),
            existing.watchId,
          );
        return { status: "duplicate", existed: true, watch: merged } as const;
      }
      return {
        status: "duplicate",
        existed: true,
        watch: params.watch,
      } as const;
    });
    return register();
  }

  /** A claim can be retired by archive while its owner awaits forge or MCP work. */
  async isThreadPrStatusWatchClaimActive(params: { watchId: string; ownerId: string }): Promise<boolean> {
    return this.stateDb.raw.prepare(`SELECT 1 FROM pr_status_watches
      WHERE watch_id = ? AND status IN ('dispatching', 'notifying_terminal') AND lease_owner = ?`).get(params.watchId, params.ownerId) !== undefined;
  }

  /** Repair subscriptions left by older versions, before startup replays cached PR events. */
  async retireArchivedThreadPrAutomation(now: number): Promise<ArchivedThreadAutomationRetirement[]> {
    const rows = this.stateDb.raw.prepare(`SELECT backend, thread_id
      FROM pr_status_watches WHERE status IN ('watching', 'dispatching', 'pending_terminal', 'notifying_terminal')
      UNION SELECT backend, thread_id FROM pr_auto_dispatch_claims WHERE status IN ('pending', 'dispatching')
      UNION SELECT backend, thread_id FROM pr_auto_dispatch_candidates
      UNION SELECT json_extract(payload, '$.backend'), json_extract(payload, '$.threadId') FROM threads
        WHERE json_type(payload, '$.prAutoDispatchEnabled') = 'true'
          AND (json_type(payload, '$.archiveRetentionStartedAt') IS NOT NULL
            OR json_type(payload, '$.archiveTombstonedAt') IS NOT NULL)`).all() as Array<{
      backend: ThreadOverlayState["backend"]; thread_id: string;
    }>;
    const archived = rows.filter((row) => this.isThreadArchivedForPrAutomation({ backend: row.backend, threadId: row.thread_id }));
    if (archived.length === 0) return [];
    return this.stateDb.raw.transaction(() => {
      const changed: ArchivedThreadAutomationRetirement[] = [];
      for (const row of archived) {
        const identity = { backend: row.backend, threadId: row.thread_id };
        if (this.isThreadArchivedForPrAutomation(identity)) {
          const retirement = this.observeArchivedThread(identity, now);
          if (retirement) changed.push(retirement);
        }
      }
      return changed;
    })();
  }

  private isThreadArchivedForPrAutomation(identity: { backend: ThreadOverlayState["backend"]; threadId: string }): boolean {
    const row = this.stateDb.raw.prepare(`SELECT
      (json_type(payload, '$.archiveRetentionStartedAt') IS NOT NULL
        OR json_type(payload, '$.archiveTombstonedAt') IS NOT NULL) AS archived
      FROM threads WHERE thread_id = ?`).get(encodeThreadIdentityKeyForStorage(buildThreadIdentityKey(identity.backend, identity.threadId))) as
      { archived: number } | undefined;
    return row?.archived === 1;
  }

  private retireThreadPrStatusWatches(identity: { backend: ThreadOverlayState["backend"]; threadId: string }, now: number): number {
    if (!this.stateDb.raw.prepare(`SELECT 1 FROM pr_status_watches
      WHERE backend = ? AND thread_id = ? AND status IN ('watching', 'dispatching', 'pending_terminal', 'notifying_terminal') LIMIT 1`)
      .get(identity.backend, identity.threadId)) return 0;
    // Archive revokes live leases too. Their owners must recheck the claim
    // before preparing or submitting a wake; restore never revives this row.
    return this.stateDb.raw.prepare(`UPDATE pr_status_watches
      SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?,
        payload = json_set(payload, '$.endedReason', 'archived')
      WHERE backend = ? AND thread_id = ? AND status IN ('watching', 'dispatching', 'pending_terminal', 'notifying_terminal')`)
      .run(now, identity.backend, identity.threadId).changes;
  }

  async hasActiveChecksWatch(params: Parameters<PrStatusWatchStorage["hasActiveChecksWatch"]>[0]): Promise<boolean> {
    return Boolean(this.stateDb.raw.prepare(
      `SELECT 1 FROM pr_status_watches
       WHERE pr_key = ? AND head_sha = ? AND head_sha <> ''
         AND status IN ('watching', 'dispatching')
         AND ((? = 'success' AND notify_on_success = 1) OR (? = 'failure' AND notify_on_failure = 1))
       LIMIT 1`,
    ).get(params.prKey, params.headSha, params.outcome, params.outcome));
  }

  async claimThreadPrStatusWatches(params: Parameters<PrStatusWatchStorage["claimThreadPrStatusWatches"]>[0]): Promise<PrStatusWatchClaimResult> {
    const claim = this.stateDb.raw.transaction((): PrStatusWatchClaimResult => {
      const activeDispatch = this.stateDb.raw
        .prepare(
          `SELECT 1
           FROM pr_status_watches
           WHERE pr_key = ? AND head_sha = ?
             AND status = 'dispatching'
             AND COALESCE(lease_expires_at, 0) > ?
           LIMIT 1`,
        )
        .get(params.prKey, params.headSha, params.now);
      if (activeDispatch) return { claims: [], threads: [] };

      const failedCheckUrl = params.failedCheckUrl ?? null;
      const candidates = this.stateDb.raw
        .prepare(
          `SELECT watch_id, backend, thread_id, pr_key, notify_on_success, attempt_count, payload
           FROM pr_status_watches AS w
           WHERE pr_key = ? AND head_sha = ? AND head_sha <> ''
             AND (
               (? = 'success' AND notify_on_success = 1)
               OR (? = 'failure' AND notify_on_failure = 1)
             )
             AND attempt_count < ?
             AND (
               status = 'watching'
               OR (
                 status = 'dispatching'
                 AND COALESCE(lease_expires_at, 0) <= ?
               )
             )
             AND (
               json_extract(payload, '$.baseline') IS NULL
               OR json_extract(payload, '$.baseline.outcome') <> ?
               OR (
                 ? IS NOT NULL
                 AND COALESCE(json_extract(payload, '$.baseline.failedCheckUrl'), '') <> ?
               )
             )
             AND (
               ? = 0
               OR NOT EXISTS (
                 SELECT 1 FROM pr_status_watches AS t
                 WHERE t.backend = w.backend AND t.thread_id = w.thread_id
                   AND t.pr_key = w.pr_key AND t.head_sha = ''
                   AND t.status IN ('watching', 'dispatching')
               )
             )
           ORDER BY created_at ASC, watch_id ASC`,
        )
        .all(
          params.prKey,
          params.headSha,
          params.outcome,
          params.outcome,
          params.maxAttempts,
          params.now,
          params.outcome,
          failedCheckUrl,
          failedCheckUrl,
          params.skipThreadsWithTerminalWatch ? 1 : 0,
        ) as Array<PrStatusWatchRow & {
          watch_id: string;
          backend: string;
          thread_id: string;
          pr_key: string;
          notify_on_success: number;
        }>;
      // The oldest uncovered watch receives the result. Covered watches are
      // settled here rather than filtered in SQL. A held watch's baseline is
      // set once: later polls of the same failure no longer select it.
      const changed: typeof candidates = [];
      const held = candidates.filter((row) =>
        isHeldPrStatusWatch(row, params.skipThreadKeys)
      );
      if (held.length > 0) {
        const baseline = JSON.stringify({
          outcome: params.outcome,
          observedAt: params.now,
          ...(params.failedCheckUrl ? { failedCheckUrl: params.failedCheckUrl } : {}),
        });
        const hold = this.stateDb.raw.prepare(
          `UPDATE pr_status_watches
           SET payload = json_set(payload, '$.baseline', json(?)), updated_at = ?
           WHERE watch_id = ? AND status = 'watching'`,
        );
        for (const row of held) {
          if (hold.run(baseline, params.now, row.watch_id).changes > 0) changed.push(row);
        }
      }
      // A failure-only watch has nothing left to wait for once its thread's
      // Auto-fix takes the failure.
      const handedOff = candidates.filter((row) =>
        isCoveredPrStatusWatch(row, params.skipThreadKeys)
        && !isHeldPrStatusWatch(row, params.skipThreadKeys)
      );
      if (handedOff.length > 0) {
        const handOff = this.stateDb.raw.prepare(
          `UPDATE pr_status_watches
           SET status = 'dispatched', lease_owner = NULL,
               lease_expires_at = NULL, updated_at = ?,
               payload = json_set(
                 payload, '$.endedReason', 'covered_by_auto_fix', '$.wokeOn', ?
               )
           WHERE watch_id = ?
             AND (
               status = 'watching'
               OR (
                 status = 'dispatching'
                 AND COALESCE(lease_expires_at, 0) <= ?
               )
             )`,
        );
        for (const row of handedOff) {
          const ended = handOff.run(params.now, params.outcome, row.watch_id, params.now);
          if (ended.changes > 0) changed.push(row);
        }
      }
      const rows = candidates
        .filter((row) => !isCoveredPrStatusWatch(row, params.skipThreadKeys))
        .slice(0, 1);
      const claimed: PrStatusWatchClaim[] = [];
      for (const row of rows) {
        const watch = parsePrStatusWatchSummary(row.payload);
        if (!watch || params.canClaim?.(watch) === false) continue;
        const updated = this.stateDb.raw
          .prepare(
            `UPDATE pr_status_watches
             SET status = 'dispatching',
                 attempt_count = attempt_count + 1,
                 lease_owner = ?, lease_expires_at = ?, updated_at = ?
             WHERE watch_id = ?
               AND (
                 status = 'watching'
                 OR (
                   status = 'dispatching'
                   AND COALESCE(lease_expires_at, 0) <= ?
                 )
               )`,
          )
          .run(
            params.ownerId,
            params.leaseExpiresAt,
            params.now,
            row.watch_id,
            params.now,
          );
        if (updated.changes > 0) {
          claimed.push({
            attemptCount: row.attempt_count + 1,
            watch,
          });
        }
      }
      return { claims: claimed, threads: uniquePrStatusWatchThreads(changed) };
    });
    return claim();
  }

  async releaseThreadPrStatusWatch(params: {
    watchId: string;
    ownerId: string;
    now: number;
    spendAttempt: boolean;
    maxAttempts: number;
  }): Promise<"watching" | "pending_terminal" | "failed" | undefined> {
    const release = this.stateDb.raw.transaction(() => {
      const row = this.stateDb.raw
        .prepare(
          `SELECT attempt_count, status
           FROM pr_status_watches
           WHERE watch_id = ? AND status IN ('dispatching', 'notifying_terminal') AND lease_owner = ?`,
        )
        .get(params.watchId, params.ownerId) as
        | { attempt_count: number; status: string }
        | undefined;
      if (!row) return undefined;
      const attemptCount = params.spendAttempt
        ? row.attempt_count
        : Math.max(0, row.attempt_count - 1);
      const status = attemptCount >= params.maxAttempts ? "failed"
        : row.status === "notifying_terminal" ? "pending_terminal" : "watching";
      this.stateDb.raw
        .prepare(
          `UPDATE pr_status_watches
           SET status = ?, attempt_count = ?, lease_owner = NULL,
               lease_expires_at = NULL, updated_at = ?,
               payload = CASE
                 WHEN ? = 'failed' THEN json_set(payload, '$.endedReason', 'failed')
                 ELSE payload
               END
           WHERE watch_id = ? AND status IN ('dispatching', 'notifying_terminal') AND lease_owner = ?`,
        )
        .run(
          status,
          attemptCount,
          params.now,
          status,
          params.watchId,
          params.ownerId,
        );
      return status;
    });
    return release();
  }

  async renewThreadPrStatusWatchLease(params: {
    watchId: string;
    ownerId: string;
    now: number;
    leaseExpiresAt: number;
  }): Promise<boolean> {
    const result = this.stateDb.raw
      .prepare(
        `UPDATE pr_status_watches
         SET lease_expires_at = ?, updated_at = ?
         WHERE watch_id = ? AND status IN ('dispatching', 'notifying_terminal') AND lease_owner = ?`,
      )
      .run(
        params.leaseExpiresAt,
        params.now,
        params.watchId,
        params.ownerId,
      );
    return result.changes > 0;
  }

  /**
   * Finish a delivered CI watch. Other threads' watches at the head that the
   * same outcome would fire end with it as `another_thread_woke`: the oldest
   * watch receives the result. Watches held back by a baseline or
   * `skipThreadKeys` keep waiting.
   */
  async finishThreadPrStatusWatch(params: {
    watchId: string;
    ownerId: string;
    prKey: string;
    headSha: string;
    outcome: "success" | "failure";
    now: number;
    failedCheckUrl?: string;
    skipThreadKeys?: ReadonlySet<string>;
  }): Promise<PrStatusWatchThreadRef[]> {
    const finish = this.stateDb.raw.transaction(() => {
      const claimed = this.stateDb.raw
        .prepare(
          `SELECT 1
           FROM pr_status_watches
           WHERE watch_id = ? AND status = 'dispatching' AND lease_owner = ?`,
        )
        .get(params.watchId, params.ownerId);
      if (!claimed) return [];
      const failedCheckUrl = params.failedCheckUrl ?? null;
      const candidates = this.stateDb.raw
        .prepare(
          `SELECT watch_id, backend, thread_id, pr_key, notify_on_success
           FROM pr_status_watches
           WHERE pr_key = ? AND head_sha = ?
             AND (
               (? = 'success' AND notify_on_success = 1)
               OR (? = 'failure' AND notify_on_failure = 1)
             )
             AND (
               (
                 status = 'watching'
                 AND (
                   json_extract(payload, '$.baseline') IS NULL
                   OR json_extract(payload, '$.baseline.outcome') <> ?
                   OR (
                     ? IS NOT NULL
                     AND COALESCE(json_extract(payload, '$.baseline.failedCheckUrl'), '') <> ?
                   )
                 )
               )
               OR (watch_id = ? AND status = 'dispatching' AND lease_owner = ?)
             )`,
        )
        .all(
          params.prKey,
          params.headSha,
          params.outcome,
          params.outcome,
          params.outcome,
          failedCheckUrl,
          failedCheckUrl,
          params.watchId,
          params.ownerId,
        ) as Array<{
          watch_id: string;
          backend: string;
          thread_id: string;
          pr_key: string;
          notify_on_success: number;
        }>;
      const ended = candidates.filter((row) =>
        row.watch_id === params.watchId
        || !isHeldPrStatusWatch(row, params.skipThreadKeys)
      );
      const update = this.stateDb.raw.prepare(
        `UPDATE pr_status_watches
         SET status = 'dispatched', lease_owner = NULL,
             lease_expires_at = NULL, updated_at = ?,
             payload = json_set(payload, '$.endedReason', ?, '$.wokeOn', ?)
         WHERE watch_id = ?
           AND (
             status = 'watching'
             OR (status = 'dispatching' AND lease_owner = ?)
           )`,
      );
      for (const row of ended) {
        // Only the claimed watch's thread got the turn.
        update.run(
          params.now,
          row.watch_id === params.watchId ? "woke" : "another_thread_woke",
          params.outcome,
          row.watch_id,
          params.ownerId,
        );
      }
      return uniquePrStatusWatchThreads(ended);
    });
    return finish();
  }

  /**
   * Bring a PR's CI watches up to date with one poll, in one transaction:
   * a CI watch on an older head moves to the new head (or ends, when its
   * thread already watches the new head), and while checks run at the head a
   * baseline stops mattering, so it is cleared. An idle poll only reads.
   */
  async advanceThreadPrStatusWatches(params: {
    prKey: string;
    headSha: string;
    /** No CI outcome yet at this head. */
    checksRunning: boolean;
    now: number;
  }): Promise<PrStatusWatchAdvanceResult> {
    const advance = this.stateDb.raw.transaction(() => {
      const stale = this.stateDb.raw
        .prepare(
          `SELECT watch_id, backend, thread_id, pr_key, head_sha,
                  notify_on_success, notify_on_failure, created_at, payload
           FROM pr_status_watches AS w
           WHERE pr_key = ? AND head_sha <> ? AND head_sha <> ''
             AND (
               status = 'watching'
               OR (
                 status = 'dispatching'
                 AND COALESCE(lease_expires_at, 0) <= ?
               )
             )
           ORDER BY created_at ASC, watch_id ASC`,
        )
        .all(params.prKey, params.headSha, params.now) as Array<{
          watch_id: string;
          backend: string;
          thread_id: string;
          pr_key: string;
          head_sha: string;
          notify_on_success: number;
          notify_on_failure: number;
          created_at: number;
          payload: string;
        }>;
      const activeAtHead = this.stateDb.raw.prepare(
        `SELECT 1
         FROM pr_status_watches
         WHERE backend = ? AND thread_id = ? AND pr_key = ? AND head_sha = ?
           AND status IN ('watching', 'dispatching')
         LIMIT 1`,
      );
      const insertFollower = this.stateDb.raw.prepare(
        `INSERT OR IGNORE INTO pr_status_watches(
           watch_id, backend, thread_id, pr_key, head_sha,
           notify_on_success, notify_on_failure,
           notify_on_merged, notify_on_closed, status, attempt_count,
           lease_owner, lease_expires_at, created_at, updated_at, payload
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 'watching', 0, NULL, NULL, ?, ?, ?)`,
      );
      const endOld = this.stateDb.raw.prepare(
        `UPDATE pr_status_watches
         SET status = 'superseded', lease_owner = NULL,
             lease_expires_at = NULL, updated_at = ?,
             payload = CASE
               WHEN ? IS NULL THEN json_set(payload, '$.endedReason', 'head_changed')
               ELSE json_set(payload, '$.endedReason', 'moved', '$.movedTo', ?)
             END
         WHERE watch_id = ?
           AND (
             status = 'watching'
             OR (
               status = 'dispatching'
               AND COALESCE(lease_expires_at, 0) <= ?
             )
           )`,
      );
      let moved = 0;
      let superseded = 0;
      const changedRows: Array<{ backend: string; thread_id: string; pr_key: string }> = [];
      for (const row of stale) {
        const watch = parsePrStatusWatchSummary(row.payload);
        let movedTo: string | null = null;
        if (
          watch
          && !activeAtHead.get(row.backend, row.thread_id, row.pr_key, params.headSha)
        ) {
          // A run belongs to its head: the new head starts from attempt 1.
          const {
            baseline: _baseline,
            runAttempt: _runAttempt,
            runId: _runId,
            ...rest
          } = watch;
          const follower: ThreadPullRequestWatchSummary = {
            ...rest,
            watchId: randomUUID(),
            headSha: params.headSha,
            followedFrom: row.head_sha,
          };
          const inserted = insertFollower.run(
            follower.watchId,
            row.backend,
            row.thread_id,
            row.pr_key,
            params.headSha,
            row.notify_on_success,
            row.notify_on_failure,
            row.created_at,
            params.now,
            JSON.stringify(follower),
          );
          if (inserted.changes > 0) movedTo = follower.watchId;
        }
        const ended = endOld.run(params.now, movedTo, movedTo, row.watch_id, params.now);
        if (ended.changes > 0) {
          if (movedTo) moved += 1;
          else superseded += 1;
          changedRows.push(row);
        }
      }

      let baselinesCleared = 0;
      if (params.checksRunning) {
        const baselined = this.stateDb.raw
          .prepare(
            `SELECT watch_id, backend, thread_id, pr_key
             FROM pr_status_watches
             WHERE pr_key = ? AND head_sha = ? AND status = 'watching'
               AND json_extract(payload, '$.baseline') IS NOT NULL`,
          )
          .all(params.prKey, params.headSha) as Array<{
            watch_id: string;
            backend: string;
            thread_id: string;
            pr_key: string;
          }>;
        if (baselined.length > 0) {
          baselinesCleared = this.stateDb.raw
            .prepare(
              `UPDATE pr_status_watches
               SET payload = json_remove(payload, '$.baseline'), updated_at = ?
               WHERE pr_key = ? AND head_sha = ? AND status = 'watching'
                 AND json_extract(payload, '$.baseline') IS NOT NULL`,
            )
            .run(params.now, params.prKey, params.headSha).changes;
          changedRows.push(...baselined);
        }
      }
      return {
        moved,
        superseded,
        baselinesCleared,
        threads: uniquePrStatusWatchThreads(changedRows),
      };
    });
    return advance();
  }

  private canReclaimPrWatchLease(ownerId: string | null, expiresAt: number | null, now: number): boolean {
    return this.options.canReclaimPrWatchLease?.(ownerId, expiresAt, now) ?? (expiresAt ?? 0) <= now;
  }

  /** Persist the observed event before trying to wake its thread. Locks and
   * project dispatch policy cannot keep a completed subscription alive. */
  async observeThreadPrTerminalWatches(params: {
    pr: PrSummary;
    observedAt: number;
    outcome: "merged" | "closed";
    now: number;
  }): Promise<PrStatusWatchThreadRef[]> {
    const prKey = buildPullRequestStatusKey(params.pr);
    const select = this.stateDb.raw.prepare(`SELECT watch_id, backend, thread_id, pr_key,
        notify_on_merged, notify_on_closed, status, lease_owner, lease_expires_at
      FROM pr_status_watches WHERE pr_key = ? AND head_sha = ''
        AND status IN ('watching', 'dispatching')`);
    type Row = { watch_id: string; backend: string; thread_id: string; pr_key: string;
      notify_on_merged: number; notify_on_closed: number; status: string;
      lease_owner: string | null; lease_expires_at: number | null };
    const eligible = (row: Row) => row.status === "watching"
      || this.canReclaimPrWatchLease(row.lease_owner, row.lease_expires_at, params.now);
    if (!(select.all(prKey) as Row[]).some(eligible)) return [];
    return this.stateDb.raw.transaction(() => {
      // Recheck ownership under the write lock, including legacy claims.
      const rows = (select.all(prKey) as Row[]).filter(eligible);
      const update = this.stateDb.raw.prepare(`UPDATE pr_status_watches
        SET status = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?,
          payload = json_set(payload, '$.endedReason', ?, '$.terminalObservation', json(?))
        WHERE watch_id = ?`);
      const endChecks = this.stateDb.raw.prepare(`UPDATE pr_status_watches
        SET status = 'superseded', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?,
          payload = json_set(payload, '$.endedReason', ?)
        WHERE backend = ? AND thread_id = ? AND pr_key = ? AND head_sha <> '' AND status = 'watching'`);
      for (const row of rows) {
        const interested = params.outcome === "merged" ? row.notify_on_merged : row.notify_on_closed;
        const reason = params.outcome === "merged" ? "pr_merged" : "pr_closed";
        update.run(interested ? "pending_terminal" : "superseded", params.now, reason,
          JSON.stringify({ pr: params.pr, observedAt: params.observedAt }), row.watch_id);
        endChecks.run(params.now, reason, row.backend, row.thread_id, prKey);
      }
      return uniquePrStatusWatchThreads(rows);
    }).immediate();
  }

  async observeThreadPrQueueRemovalWatches(params: {
    pr: PrSummary;
    observedAt: number;
    removedAt: number;
    now: number;
  }): Promise<PrStatusWatchThreadRef[]> {
    const prKey = buildPullRequestStatusKey(params.pr);
    // Only watches armed before the removal: one armed after it is waiting
    // for the next attempt, and must not wake on the old removal. A woken
    // watch has ended, so each removal wakes a watch at most once.
    const select = this.stateDb.raw.prepare(`SELECT watch_id, backend, thread_id, pr_key
      FROM pr_status_watches WHERE pr_key = ? AND head_sha = '' AND status = 'watching'
        AND notify_on_merged = 1 AND created_at < ?`);
    type Row = { watch_id: string; backend: string; thread_id: string; pr_key: string };
    if ((select.all(prKey, params.removedAt) as Row[]).length === 0) return [];
    return this.stateDb.raw.transaction(() => {
      const rows = select.all(prKey, params.removedAt) as Row[];
      const update = this.stateDb.raw.prepare(`UPDATE pr_status_watches
        SET status = 'pending_terminal', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?,
          payload = json_set(payload, '$.endedReason', 'pr_dequeued', '$.terminalObservation', json(?))
        WHERE watch_id = ? AND status = 'watching'`);
      const observation = JSON.stringify({ pr: params.pr, observedAt: params.observedAt });
      for (const row of rows) update.run(params.now, observation, row.watch_id);
      return uniquePrStatusWatchThreads(rows);
    }).immediate();
  }

  /** Pending notifications carry their original observation, even if the PR
   * later reopens or its status cache is evicted. They are not subscriptions. */
  async listPendingPrTerminalWatchObservations(params: {
    backend?: ThreadOverlayState["backend"]; threadId?: string;
  } = {}): Promise<PrTerminalWatchObservation[]> {
    const backend = params.backend ?? null;
    // The four-state predicate admits the partial retry index. Keep saved
    // observations in row order, including across threads at startup.
    const rows = (backend === null
      ? this.stateDb.raw.prepare(`SELECT payload FROM pr_status_watches
          WHERE status IN ('pending_terminal', 'notifying_terminal')
            AND status IN ('watching', 'dispatching', 'pending_terminal', 'notifying_terminal')
          ORDER BY rowid`).all()
      : this.stateDb.raw.prepare(`SELECT payload FROM pr_status_watches
          WHERE status IN ('pending_terminal', 'notifying_terminal')
            AND status IN ('watching', 'dispatching', 'pending_terminal', 'notifying_terminal')
            AND backend = ? AND thread_id = ?
          ORDER BY rowid`).all(backend, params.threadId ?? null)) as Array<{ payload: string }>;
    const observations = new Map<string, PrTerminalWatchObservation>();
    for (const row of rows) {
      const { terminalObservation } = JSON.parse(row.payload) as { terminalObservation: PrTerminalWatchObservation };
      observations.set(JSON.stringify(terminalObservation), terminalObservation);
    }
    return [...observations.values()];
  }

  /**
   * Claim every eligible merge/close watch on a PR. Unlike a CI watch, each
   * thread is woken: every thread that asked to hear about the merge may own
   * resources to release for it.
   */
  async claimThreadPrTerminalWatches(params: {
    prKey: string;
    now: number;
    ownerId: string;
    leaseExpiresAt: number;
    maxAttempts: number;
  }): Promise<PrStatusWatchClaim[]> {
    const claim = this.stateDb.raw.transaction(() => {
      const rows = this.stateDb.raw
        .prepare(
          `SELECT watch_id, attempt_count, payload, status, lease_owner, lease_expires_at
           FROM pr_status_watches
           WHERE pr_key = ? AND head_sha = ''
             AND attempt_count < ?
             AND status IN ('pending_terminal', 'notifying_terminal')
           ORDER BY created_at ASC, watch_id ASC`,
        )
        .all(
          params.prKey,
          params.maxAttempts,
        ) as Array<PrStatusWatchRow & { watch_id: string; status: string;
          lease_owner: string | null; lease_expires_at: number | null }>;
      const claimed: PrStatusWatchClaim[] = [];
      const update = this.stateDb.raw.prepare(
        `UPDATE pr_status_watches
         SET status = 'notifying_terminal',
             attempt_count = attempt_count + 1,
             lease_owner = ?, lease_expires_at = ?, updated_at = ?
         WHERE watch_id = ?`,
      );
      for (const row of rows) {
        if (row.status === "notifying_terminal"
          && !this.canReclaimPrWatchLease(row.lease_owner, row.lease_expires_at, params.now)) continue;
        const watch = parsePrStatusWatchSummary(row.payload);
        if (!watch) continue;
        const updated = update.run(
          params.ownerId,
          params.leaseExpiresAt,
          params.now,
          row.watch_id,
        );
        if (updated.changes > 0) {
          const { terminalObservation } = JSON.parse(row.payload) as { terminalObservation: PrTerminalWatchObservation };
          claimed.push({ attemptCount: row.attempt_count + 1, watch, terminalObservation });
        }
      }
      return claimed;
    });
    return claim.immediate();
  }

  /**
   * Finish delivery of a previously observed terminal event. Subscriptions
   * ended at observation; only the pending notification owns this lease.
   */
  async finishThreadPrTerminalWatch(params: {
    watchId: string;
    ownerId: string;
    outcome: "merged" | "closed" | "dequeued";
    now: number;
  }): Promise<void> {
    const finish = this.stateDb.raw.transaction(() => {
      const claimed = this.stateDb.raw
        .prepare(
          `SELECT backend, thread_id, pr_key
           FROM pr_status_watches
           WHERE watch_id = ? AND status = 'notifying_terminal' AND lease_owner = ?`,
        )
        .get(params.watchId, params.ownerId) as
        | { backend: string; thread_id: string; pr_key: string }
        | undefined;
      if (!claimed) return;
      if (params.outcome === "dequeued") {
        // The merge it waited for did not happen: no watched event woke it.
        this.stateDb.raw
          .prepare(
            `UPDATE pr_status_watches
             SET status = 'dispatched', lease_owner = NULL,
                 lease_expires_at = NULL, updated_at = ?,
                 payload = json_set(payload, '$.endedReason', 'pr_dequeued')
             WHERE watch_id = ? AND status = 'notifying_terminal' AND lease_owner = ?`,
          )
          .run(params.now, params.watchId, params.ownerId);
        return;
      }
      this.stateDb.raw
        .prepare(
          `UPDATE pr_status_watches
           SET status = 'dispatched', lease_owner = NULL,
               lease_expires_at = NULL, updated_at = ?,
               payload = json_set(payload, '$.endedReason', 'woke', '$.wokeOn', ?)
           WHERE watch_id = ? AND status = 'notifying_terminal' AND lease_owner = ?`,
        )
        .run(params.now, params.outcome, params.watchId, params.ownerId);
    });
    finish();
  }

  /**
   * PR keys that still have an undelivered merge/close watch, optionally for
   * one thread. The caller re-offers each terminal PR's cached status, since
   * the poller no longer fetches a PR once it is merged or closed.
   */
  async listPendingPrTerminalWatchPrKeys(params: {
    backend?: ThreadOverlayState["backend"];
    threadId?: string;
    unobservedOnly?: boolean;
  } = {}): Promise<string[]> {
    const rows = (params.backend && params.threadId
      ? this.stateDb.raw
          .prepare(
            `SELECT DISTINCT pr_key
             FROM pr_status_watches
             WHERE head_sha = '' AND status IN ('watching', 'dispatching', 'pending_terminal', 'notifying_terminal')
               AND (? = 0 OR status IN ('watching', 'dispatching'))
               AND backend = ? AND thread_id = ?
             ORDER BY pr_key`,
          )
          .all(params.unobservedOnly ? 1 : 0, params.backend, params.threadId)
      : this.stateDb.raw
          .prepare(
            `SELECT DISTINCT pr_key
             FROM pr_status_watches
             WHERE head_sha = '' AND status IN ('watching', 'dispatching', 'pending_terminal', 'notifying_terminal')
               AND (? = 0 OR status IN ('watching', 'dispatching'))
             ORDER BY pr_key`,
          )
          .all(params.unobservedOnly ? 1 : 0)) as Array<{ pr_key: string }>;
    return rows.map((row) => row.pr_key);
  }

  /** Every undelivered watch, across threads. */
  async listAllActiveThreadPrStatusWatches(prKey?: string): Promise<ThreadPullRequestWatchSummary[]> {
    const rows = (prKey === undefined
      ? this.stateDb.raw.prepare(
        `SELECT payload
         FROM pr_status_watches
         WHERE status IN ('watching', 'dispatching')
         ORDER BY created_at ASC`,
      ).all()
      : this.stateDb.raw.prepare(
        `SELECT payload
         FROM pr_status_watches
         WHERE pr_key = ? AND status IN ('watching', 'dispatching')
         ORDER BY created_at ASC`,
      ).all(prKey)) as Array<{ payload: string }>;
    return rows.flatMap((row) => {
      const watch = parsePrStatusWatchSummary(row.payload);
      return watch ? [watch] : [];
    });
  }

  /**
   * Move undelivered watches stored under a renamed repository's old name to
   * the name the forge reports now. Status snapshots carry the new name, and
   * every claim matches `pr_key` exactly, so an old-name watch would never
   * fire. A watch whose thread already watches the new name for the same head
   * merges into that watch. A watch held by a live dispatch lease is left
   * alone: its owner finishes it by its current key.
   *
   * Reads only until a row needs moving, then commits once.
   */
  async canonicalizeThreadPrStatusWatchKeys(params: {
    canonicalizePrKey: (key: string) => string;
    canonicalizePrUrl: (url: string) => string;
    now: number;
  }): Promise<number> {
    const select = `SELECT watch_id, backend, thread_id, pr_key, head_sha, status, payload
       FROM pr_status_watches
       WHERE status IN ('watching', 'pending_terminal')
         OR (status IN ('dispatching', 'notifying_terminal') AND COALESCE(lease_expires_at, 0) <= ?)
       ORDER BY created_at ASC, watch_id ASC`;
    type Row = {
      watch_id: string;
      backend: string;
      thread_id: string;
      pr_key: string;
      head_sha: string;
      status: string;
      payload: string;
    };
    const needsMove = (row: Row) => params.canonicalizePrKey(row.pr_key) !== row.pr_key;
    const candidates = this.stateDb.raw.prepare(select).all(params.now) as Row[];
    if (!candidates.some(needsMove)) return 0;
    const move = this.stateDb.raw.transaction(() => {
      // Read again inside the write lock; another instance may have moved them.
      const rows = (this.stateDb.raw.prepare(select).all(params.now) as Row[]).filter(needsMove);
      const findTarget = this.stateDb.raw.prepare(
        `SELECT watch_id, payload
         FROM pr_status_watches
         WHERE backend = ? AND thread_id = ? AND pr_key = ? AND head_sha = ?
           AND status IN ('watching', 'dispatching')
         LIMIT 1`,
      );
      const writeNotify = (watchId: string, watch: ThreadPullRequestWatchSummary, prKey: string) =>
        this.stateDb.raw
          .prepare(
            `UPDATE pr_status_watches
             SET pr_key = ?, notify_on_success = ?, notify_on_failure = ?,
                 notify_on_merged = ?, notify_on_closed = ?,
                 updated_at = ?, payload = ?
             WHERE watch_id = ?`,
          )
          .run(
            prKey,
            watch.notifyOn.includes("success") ? 1 : 0,
            watch.notifyOn.includes("failure") ? 1 : 0,
            watch.notifyOn.includes("merged") ? 1 : 0,
            watch.notifyOn.includes("closed") ? 1 : 0,
            params.now,
            JSON.stringify(watch),
            watchId,
          );
      let moved = 0;
      for (const row of rows) {
        const watch = parsePrStatusWatchSummary(row.payload);
        if (!watch) continue;
        const prKey = params.canonicalizePrKey(row.pr_key);
        if (row.status === "pending_terminal" || row.status === "notifying_terminal") {
          // Events belong to their original observation, independently of a
          // reopened PR's new subscription at the destination key.
          const payload = JSON.parse(row.payload) as ThreadPullRequestWatchSummary & {
            terminalObservation: PrTerminalWatchObservation;
          };
          const observation = payload.terminalObservation;
          const url = params.canonicalizePrUrl(observation.pr.url);
          const identity = resolvePullRequestIdentity({ ...observation.pr, org: "", repo: "", url });
          this.stateDb.raw.prepare(`UPDATE pr_status_watches SET pr_key = ?, updated_at = ?, payload = ? WHERE watch_id = ?`)
            .run(prKey, params.now, JSON.stringify({
              ...payload,
              prKey,
              prUrl: params.canonicalizePrUrl(watch.prUrl),
              terminalObservation: { ...observation, pr: { ...observation.pr, ...identity, url } },
            }), row.watch_id);
          moved += 1;
          continue;
        }
        const target = findTarget.get(row.backend, row.thread_id, prKey, row.head_sha) as
          | { watch_id: string; payload: string }
          | undefined;
        const existing = target ? parsePrStatusWatchSummary(target.payload) : undefined;
        if (target && existing) {
          writeNotify(target.watch_id, {
            ...existing,
            notifyOn: [...new Set([...existing.notifyOn, ...watch.notifyOn])],
            failureHandledByAutoFix: existing.failureHandledByAutoFix && watch.failureHandledByAutoFix,
          }, prKey);
          this.stateDb.raw
            .prepare(
              `UPDATE pr_status_watches
               SET status = 'superseded', lease_owner = NULL,
                   lease_expires_at = NULL, updated_at = ?
               WHERE watch_id = ?`,
            )
            .run(params.now, row.watch_id);
        } else {
          writeNotify(row.watch_id, {
            ...watch,
            prKey,
            prUrl: params.canonicalizePrUrl(watch.prUrl),
          }, prKey);
        }
        moved += 1;
      }
      return moved;
    });
    return move.immediate();
  }

  async listActiveThreadPrStatusWatches(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
  }): Promise<ThreadPullRequestWatchSummary[]> {
    const rows = this.stateDb.raw
      .prepare(
        `SELECT payload
         FROM pr_status_watches
         WHERE backend = ? AND thread_id = ?
           AND status IN ('watching', 'dispatching')
         ORDER BY created_at ASC`,
      )
      .all(params.backend, params.threadId) as Array<{ payload: string }>;
    return rows.flatMap((row) => {
      const watch = parsePrStatusWatchSummary(row.payload);
      return watch ? [watch] : [];
    });
  }

  /** Every active watch on this instance, for the operator's indicators. */
  async listAllActivePrStatusWatches(): Promise<ThreadPullRequestWatchSummary[]> {
    const rows = this.stateDb.raw
      .prepare(
        `SELECT payload
         FROM pr_status_watches
         WHERE status IN ('watching', 'dispatching')
         ORDER BY created_at ASC, watch_id ASC`,
      )
      .all() as Array<{ payload: string }>;
    return rows.flatMap((row) => {
      const watch = parsePrStatusWatchSummary(row.payload);
      return watch ? [watch] : [];
    });
  }

  /** A thread's ended watches, newest first, from the retained rows. */
  async listThreadPrStatusWatchHistory(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    limit: number;
  }): Promise<ThreadPrWatchHistoryEntry[]> {
    const rows = this.stateDb.raw
      .prepare(
        `SELECT payload, status, updated_at
         FROM pr_status_watches
         WHERE backend = ? AND thread_id = ?
           AND status IN ('dispatched', 'superseded', 'cancelled', 'failed')
         ORDER BY updated_at DESC, watch_id DESC
         LIMIT ?`,
      )
      .all(
        params.backend,
        params.threadId,
        Math.max(1, Math.floor(params.limit)),
      ) as Array<{ payload: string; status: string; updated_at: number }>;
    return rows.flatMap((row) => {
      const watch = parsePrStatusWatchSummary(row.payload) as
        | (ThreadPullRequestWatchSummary & Partial<ThreadPrWatchHistoryEntry>)
        | undefined;
      if (!watch) return [];
      return [{
        ...watch,
        status: row.status as ThreadPrWatchHistoryEntry["status"],
        updatedAt: row.updated_at,
      }];
    });
  }

  /**
   * Stop one watch for the operator, or for the agent when `endedReason`
   * says so. A watch being delivered under a live lease is left alone: its
   * wake is already on the way.
   */
  async cancelThreadPrStatusWatch(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    watchId: string;
    now: number;
    endedReason?: "cancelled_by_operator" | "cancelled_by_agent";
  }): Promise<PrStatusWatchThreadRef | undefined> {
    const cancel = this.stateDb.raw.transaction(() => {
      const row = this.stateDb.raw
        .prepare(
          `SELECT backend, thread_id, pr_key
           FROM pr_status_watches
           WHERE watch_id = ? AND backend = ? AND thread_id = ?`,
        )
        .get(params.watchId, params.backend, params.threadId) as
        | { backend: string; thread_id: string; pr_key: string }
        | undefined;
      if (!row) return undefined;
      const updated = this.stateDb.raw
        .prepare(
          `UPDATE pr_status_watches
           SET status = 'cancelled', lease_owner = NULL,
               lease_expires_at = NULL, updated_at = ?,
               payload = json_set(payload, '$.endedReason', ?)
           WHERE watch_id = ?
             AND (
               status IN ('watching', 'pending_terminal')
               OR (
                 status IN ('dispatching', 'notifying_terminal')
                 AND COALESCE(lease_expires_at, 0) <= ?
               )
             )`,
        )
        .run(
          params.now,
          params.endedReason ?? "cancelled_by_operator",
          params.watchId,
          params.now,
        );
      return updated.changes > 0 ? uniquePrStatusWatchThreads([row])[0] : undefined;
    });
    return cancel();
  }

  async cancelThreadPrStatusWatchesForPr(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    prKey: string;
    now: number;
  }): Promise<number> {
    const result = this.stateDb.raw
      .prepare(
        `UPDATE pr_status_watches
         SET status = 'cancelled', lease_owner = NULL,
             lease_expires_at = NULL, updated_at = ?,
             payload = json_set(payload, '$.endedReason', 'detached')
         WHERE backend = ? AND thread_id = ? AND pr_key = ?
           AND (
             status IN ('watching', 'pending_terminal')
             OR (
               status IN ('dispatching', 'notifying_terminal')
               AND COALESCE(lease_expires_at, 0) <= ?
             )
           )`,
      )
      .run(
        params.now,
        params.backend,
        params.threadId,
        params.prKey,
        params.now,
      );
    return result.changes;
  }

  async setThreadCodexEnvironmentRuntime(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    codexEnvironmentRuntime?: ThreadOverlayState["codexEnvironmentRuntime"];
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const nextState: ThreadOverlayState = {
      ...current,
      codexEnvironmentRuntime: params.codexEnvironmentRuntime,
    };
    this.putThread(threadKey, nextState);
    this.codexEnvironmentLiveOutput.prune(threadKey, params.codexEnvironmentRuntime);
    return nextState;
  }

  /**
   * Record a running action's latest output in memory. Reads of the thread
   * see it immediately; sqlite gets it at the run's next boundary write.
   */
  setThreadCodexEnvironmentActionLiveOutput(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    runId: string;
    output: string;
  }): void {
    this.codexEnvironmentLiveOutput.set(
      buildThreadIdentityKey(params.backend, params.threadId),
      params.runId,
      params.output,
    );
  }

  /** Forget a run's live output, for example once its exit is recorded. */
  dropThreadCodexEnvironmentActionLiveOutput(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    runId: string;
  }): void {
    this.codexEnvironmentLiveOutput.drop(
      buildThreadIdentityKey(params.backend, params.threadId),
      params.runId,
    );
  }

  /**
   * Persist every live output tail that sqlite does not have yet, in one
   * transaction. Runs at app shutdown. Returns the number of rows written.
   */
  flushThreadCodexEnvironmentActionLiveOutputs(): number {
    const updates = this.codexEnvironmentLiveOutput.threadKeys().flatMap((threadKey) => {
      const stored = this.readStoredThread(threadKey);
      const merged = this.codexEnvironmentLiveOutput.apply(threadKey, stored);
      return merged && merged !== stored ? [{ threadKey, state: merged }] : [];
    });
    if (updates.length > 0) {
      this.stateDb.raw.transaction(() => {
        for (const { threadKey, state } of updates) this.putThread(threadKey, state);
      })();
    }
    this.codexEnvironmentLiveOutput.clear();
    return updates.length;
  }

  async setThreadMessagingPdfToolCatalogVersion(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    version: number;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const nextState: ThreadOverlayState = {
      ...current,
      messagingPdfToolCatalogVersion: params.version,
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async setThreadMcpConnectionIds(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    connectionIds: string[];
    providerServersEnabled?: boolean;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const connectionIds = [
      ...new Set(params.connectionIds.map((id) => id.trim()).filter(Boolean)),
    ];
    // `true` is the default, so it is stored as absence. Only an explicit
    // opt-out needs a row, which keeps the overlay JSON free of a field on
    // every thread that never touched the setting.
    const providerServersEnabled = params.providerServersEnabled === false
      ? false
      : undefined;
    // Only a change to the connection set revokes gateway conversation
    // grants. Reordering it, or toggling the backend's own servers, leaves
    // every gateway tool exactly as reachable as before.
    const connectionsChanged = !sameMcpConnectionSet(current.mcpConnectionIds ?? [], connectionIds);
    const nextState: ThreadOverlayState = {
      ...current,
      ...(connectionsChanged ? { mcpSelectionRevision: randomUUID() } : {}),
      ...(connectionIds.length > 0
        ? { mcpConnectionIds: connectionIds }
        : { mcpConnectionIds: undefined }),
      ...(params.providerServersEnabled === undefined
        ? {}
        : { mcpProviderServersEnabled: providerServersEnabled }),
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async turnOffCodexFastEverywhere(): Promise<{
    launchpadCount: number;
    threadCount: number;
    updatedThreadIds: string[];
  }> {
    const rows = this.stateDb.raw
      .prepare("SELECT thread_id, payload FROM threads")
      .all() as Array<{ thread_id: string; payload: string }>;
    let threadCount = 0;
    const updatedThreadIds: string[] = [];
    for (const row of rows) {
      try {
        const thread = JSON.parse(row.payload) as ThreadOverlayState;
        if (thread.backend !== "codex"
          || (thread.fastMode !== true && thread.serviceTier !== "ultrafast")) {
          continue;
        }
        this.putThread(row.thread_id, {
          ...thread,
          fastMode: false,
          serviceTier: undefined,
        });
        updatedThreadIds.push(thread.threadId);
        threadCount += 1;
      } catch {
        // Ignore malformed cache rows. A later reconciliation can repair them.
      }
    }

    const launchpads = await this.listDirectoryLaunchpads();
    let launchpadCount = 0;
    for (const launchpad of launchpads) {
      if (launchpad.backend !== "codex"
        || (launchpad.fastMode !== true && launchpad.serviceTier !== "ultrafast")) {
        continue;
      }
      await this.upsertDirectoryLaunchpad({
        ...applyNavigationLaunchpadProviderSettingsPatch(launchpad, {
          fastMode: false,
          serviceTier: undefined,
        }),
        updatedAt: Date.now(),
      });
      launchpadCount += 1;
    }

    const defaults = await this.getLaunchpadDefaults();
    await this.setLaunchpadDefaults({
      providerSettings: {
        ...(defaults.providerSettings ?? {}),
        codex: {
          ...(defaults.providerSettings?.codex ?? {}),
          fastMode: false,
          serviceTier: undefined,
        },
      },
      ...(defaults.backend === "codex"
        ? {
            fastMode: false,
            serviceTier: undefined,
          }
        : {}),
    });

    return { launchpadCount, threadCount, updatedThreadIds };
  }

  async setThreadExpectedBranch(params: {
    backend: ThreadOverlayState["backend"];
    branch: string;
    threadId: string;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const nextState: ThreadOverlayState = {
      ...current,
      gitBranch: params.branch,
      observedGitBranch: params.branch,
      retainedBranchDriftPairs: (current.retainedBranchDriftPairs ?? []).filter(
        (pair) =>
          pair.expectedBranch !== params.branch &&
          pair.observedBranch !== params.branch,
      ),
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async setThreadObservedBranch(params: {
    backend: ThreadOverlayState["backend"];
    branch?: string;
    expectedBranch?: string;
    threadId: string;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const previousObservedBranch = current.observedGitBranch?.trim();
    const nextObservedBranch = params.branch?.trim();
    const fallbackExpectedBranch =
      !current.gitBranch?.trim() &&
      previousObservedBranch &&
      nextObservedBranch &&
      previousObservedBranch !== nextObservedBranch
        ? previousObservedBranch
        : undefined;
    const requestedExpectedBranch = params.expectedBranch?.trim() || undefined;
    const currentExpectedBranch = current.gitBranch?.trim() || undefined;
    const shouldApplyRequestedExpectedBranch = Boolean(
      requestedExpectedBranch &&
      (
        !currentExpectedBranch
        || requestedExpectedBranch === nextObservedBranch
      ),
    );
    const nextState: ThreadOverlayState = {
      ...current,
      gitBranch: shouldApplyRequestedExpectedBranch
        ? requestedExpectedBranch
        : currentExpectedBranch ?? fallbackExpectedBranch,
      observedGitBranch: params.branch,
    };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async retainThreadBranchDrift(params: {
    backend: ThreadOverlayState["backend"];
    expectedBranch: string;
    observedBranch: string;
    retainedAt?: number;
    threadId: string;
  }): Promise<ThreadOverlayState> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.getThread(threadKey) ?? {
      backend: params.backend,
      threadId: params.threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
    };
    const retainedBranchDriftPairs = [
      ...(current.retainedBranchDriftPairs ?? []).filter(
        (pair) =>
          pair.expectedBranch !== params.expectedBranch ||
          pair.observedBranch !== params.observedBranch,
      ),
      {
        expectedBranch: params.expectedBranch,
        observedBranch: params.observedBranch,
        retainedAt: params.retainedAt ?? Date.now(),
      },
    ];
    const nextState: ThreadOverlayState = { ...current, retainedBranchDriftPairs };
    this.putThread(threadKey, nextState);
    return nextState;
  }

  async getLaunchpadDefaults(): Promise<NavigationLaunchpadDefaults> {
    return this.readLaunchpadDefaults();
  }

  /** `provider` names whose settings the patch holds; it defaults to the defaults' own. */
  async setLaunchpadDefaults(
    patch: Partial<NavigationLaunchpadDefaults>,
    options?: { provider?: string },
  ): Promise<NavigationLaunchpadDefaults> {
    const hasSavedRows = Boolean(
      this.stateDb.raw.prepare("SELECT 1 FROM launchpad_defaults LIMIT 1").get(),
    );
    const current = hasSavedRows
      ? this.readLaunchpadDefaults()
      : {
          backend: "codex" as const,
          executionMode: resolveDefaultLaunchpadExecutionMode("codex"),
          providerSettings: {},
        };
    const next = normalizeLaunchpadDefaults(
      applyNavigationLaunchpadDefaultsPatch(
        current,
        patch,
        options?.provider ?? navigationLaunchpadProviderKey(current),
      ),
    );
    this.writeLaunchpadDefaults(next);
    return next;
  }

  /** A profile model change replaces saved and learned model choices together. */
  applyProviderModelDefaults(
    previous: Record<string, DesktopProviderModelDefaults>,
    next: Record<string, DesktopProviderModelDefaults>,
  ): number {
    const changedBackends = changedProviderModelDefaultBackends(previous, next);
    const changedAccessBackends = changedProviderExecutionModeDefaultBackends(
      previous,
      next,
    );
    if (changedBackends.length === 0 && changedAccessBackends.length === 0) {
      return 0;
    }
    // Access reaches every local launchpad, including ones that have not
    // used the provider yet.
    const apply = <T extends NavigationLaunchpadDefaults>(
      launchpad: T,
      includeAllModels: boolean,
    ): T => applyNavigationLaunchpadProviderExecutionModeDefaults(
      applyNavigationLaunchpadProviderModelDefaults(
        launchpad, next, changedBackends, includeAllModels,
      ),
      next,
      changedAccessBackends,
      true,
    );

    // One commit regardless of the number of directories or changed providers.
    return this.stateDb.raw.transaction(() => {
      this.writeLaunchpadDefaults(apply(this.readLaunchpadDefaults(), true));
      const update = this.stateDb.raw.prepare(
        "UPDATE directory_launchpads SET payload = ?, updated_at = ?, settings_touched_at = COALESCE(?, settings_touched_at) WHERE directory_path = ?",
      );
      const now = Date.now();
      let count = 0;
      for (const launchpad of Object.values(this.readAllDirectoryLaunchpads())) {
        // Peer sub-threads retain a plain key and record the owner in the draft.
        if (launchpad.federationTarget?.scope === "remote" || isRemoteLaunchpadStorageKey(launchpad.directoryKey)) continue;
        const usesChangedModelBackend = changedBackends.some((backend) =>
          navigationLaunchpadProviderKey(launchpad) === backend
          || launchpad.providerSettings?.[backend] !== undefined
        );
        if (changedAccessBackends.length === 0 && !usesChangedModelBackend) continue;
        const updated = apply(launchpad, false);
        updated.updatedAt = now;
        // The access pass reaches every launchpad, but a profile setting is
        // not the operator touching this one. Stamping an untouched launchpad
        // would make it a Directories row and stop it following the defaults.
        const settingsTouchedAt = usesChangedModelBackend
          ? now
          : launchpad.settingsTouchedAt;
        if (settingsTouchedAt === undefined) {
          delete updated.settingsTouchedAt;
        } else {
          updated.settingsTouchedAt = settingsTouchedAt;
        }
        update.run(
          JSON.stringify(updated),
          now,
          settingsTouchedAt ?? null,
          updated.directoryKey,
        );
        count += 1;
      }
      return count;
    })();
  }

  /**
   * One-time startup check for the Full Access default.
   *
   * Retires the older Auto-access rewrite without modifying any saved
   * launchpad row: upgrading from Default or Auto must never silently remove
   * the workspace sandbox from projects with a saved access level. Existing
   * profiles with saved launchpads instead receive a one-time notice offering
   * to keep Auto or apply Full Access everywhere. One commit, at most once per
   * profile.
   */
  migrateLegacyLaunchpadExecutionModes(): void {
    if (this.stateDb.getMeta(LAUNCHPAD_FULL_ACCESS_MIGRATION_META_KEY)) return;
    this.stateDb.raw.transaction(() => {
      let hasLowerSavedAccess = false;
      const defaultsRows = this.stateDb.raw
        .prepare("SELECT key, value FROM launchpad_defaults")
        .all() as { key: string; value: string }[];
      if (defaultsRows.length > 0) {
        try {
          const stored = Object.fromEntries(
            defaultsRows.map((row) => [row.key, JSON.parse(row.value) as unknown]),
          ) as Partial<NavigationLaunchpadDefaults>;
          const topBackend = typeof stored.backend === "string" ? stored.backend : "codex";
          if (
            stored.executionMode
            && stored.executionMode !== "full-access"
            && resolveDefaultLaunchpadExecutionMode(topBackend) === "full-access"
          ) {
            hasLowerSavedAccess = true;
          }
          for (const [provider, entry] of Object.entries(stored.providerSettings ?? {})) {
            if (
              entry?.executionMode
              && entry.executionMode !== "full-access"
              && resolveDefaultLaunchpadExecutionMode(provider) === "full-access"
            ) {
              hasLowerSavedAccess = true;
            }
          }
        } catch {
          // Ignore malformed rows during startup check.
        }
      }
      if (!hasLowerSavedAccess) {
        const rows = this.stateDb.raw
          .prepare("SELECT payload FROM directory_launchpads")
          .all() as { payload: string }[];
        for (const row of rows) {
          try {
            const stored = JSON.parse(row.payload) as Partial<DirectoryLaunchpadOverlayState>;
            const topBackend = typeof stored?.backend === "string" ? stored.backend : "codex";
            if (
              stored?.executionMode
              && stored.executionMode !== "full-access"
              && resolveDefaultLaunchpadExecutionMode(topBackend) === "full-access"
            ) {
              hasLowerSavedAccess = true;
              break;
            }
            for (const [provider, entry] of Object.entries(stored?.providerSettings ?? {})) {
              if (
                entry?.executionMode
                && entry.executionMode !== "full-access"
                && resolveDefaultLaunchpadExecutionMode(provider) === "full-access"
              ) {
                hasLowerSavedAccess = true;
                break;
              }
            }
            if (hasLowerSavedAccess) break;
          } catch {
            continue;
          }
        }
      }
      if (hasLowerSavedAccess) {
        this.stateDb.setMeta(LAUNCHPAD_FULL_ACCESS_NOTICE_META_KEY, "pending");
      }
      if (this.stateDb.getMeta(LAUNCHPAD_AUTO_ACCESS_NOTICE_META_KEY) === "pending") {
        this.stateDb.setMeta(LAUNCHPAD_AUTO_ACCESS_NOTICE_META_KEY, "dismissed");
      }
      this.stateDb.setMeta(LAUNCHPAD_FULL_ACCESS_MIGRATION_META_KEY, "1");
    })();
  }

  /** Whether the upgrade notice about the Full Access default still waits to be closed. */
  isLaunchpadAutoAccessNoticePending(): boolean {
    return this.stateDb.getMeta(LAUNCHPAD_FULL_ACCESS_NOTICE_META_KEY) === "pending";
  }

  /** Closes the upgrade notice for good. Writes only when it was pending. */
  dismissLaunchpadAutoAccessNotice(): void {
    if (!this.isLaunchpadAutoAccessNoticePending()) return;
    this.stateDb.setMeta(LAUNCHPAD_FULL_ACCESS_NOTICE_META_KEY, "dismissed");
  }

  /** The remembered Star Map manager thread, if one was ever created. */
  getStarMapManagerThread():
    | { backend: string; threadId: string }
    | undefined {
    return this.readManagerThreadMeta(STAR_MAP_MANAGER_THREAD_META_KEY);
  }

  setStarMapManagerThread(thread: { backend: string; threadId: string }): void {
    this.writeManagerThreadMeta(STAR_MAP_MANAGER_THREAD_META_KEY, thread);
  }

  /** The ordinary Voice manager thread saved by older profiles. */
  getVoiceManagerThread():
    | { backend: string; threadId: string }
    | undefined {
    return this.readManagerThreadMeta(VOICE_MANAGER_THREAD_META_KEY);
  }

  setVoiceManagerThread(thread: { backend: string; threadId: string }): void {
    this.writeManagerThreadMeta(VOICE_MANAGER_THREAD_META_KEY, thread);
  }

  clearVoiceManagerThread(remembered: { backend: string; threadId: string }): void {
    const raw = this.stateDb.getMeta(VOICE_MANAGER_THREAD_META_KEY);
    const current = this.getVoiceManagerThread();
    if (raw && current?.backend === remembered.backend && current.threadId === remembered.threadId) {
      this.stateDb.deleteMetaIfValue(VOICE_MANAGER_THREAD_META_KEY, raw);
    }
  }

  private readManagerThreadMeta(
    key: string,
  ): { backend: string; threadId: string } | undefined {
    const raw = this.stateDb.getMeta(key);
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as { backend?: unknown; threadId?: unknown };
      if (
        typeof parsed?.backend !== "string"
        || typeof parsed?.threadId !== "string"
        || parsed.backend.length === 0
        || parsed.threadId.length === 0
      ) {
        return undefined;
      }
      return { backend: parsed.backend, threadId: parsed.threadId };
    } catch {
      // A meta row we cannot parse is one we re-create rather than trust.
      return undefined;
    }
  }

  private writeManagerThreadMeta(
    key: string,
    thread: { backend: string; threadId: string },
  ): void {
    this.stateDb.setMeta(
      key,
      JSON.stringify({ backend: thread.backend, threadId: thread.threadId }),
    );
  }

  getNavigationBrowseModeSync(): NavigationBrowseMode {
    return normalizeNavigationBrowseMode(
      this.stateDb.getMeta(NAVIGATION_BROWSE_MODE_META_KEY),
    );
  }

  getNavigationResumeStateSync(): NavigationResumeState | undefined {
    const raw = this.stateDb.getMeta("navigation_resume_state");
    try { return raw ? normalizeNavigationResumeState(JSON.parse(raw)) : undefined; }
    catch { return undefined; }
  }

  setNavigationResumeState(state: NavigationResumeState): void {
    const normalized = normalizeNavigationResumeState(state);
    if (!normalized) throw new Error("Invalid navigation resume state.");
    const payload = JSON.stringify(normalized);
    if (payload !== this.stateDb.getMeta("navigation_resume_state")) {
      this.stateDb.setMeta("navigation_resume_state", payload);
    }
  }

  async getNavigationBrowseMode(): Promise<NavigationBrowseMode> {
    return this.getNavigationBrowseModeSync();
  }

  async setNavigationBrowseMode(
    browseMode: NavigationBrowseMode,
  ): Promise<NavigationBrowseMode> {
    const normalized = normalizeNavigationBrowseMode(browseMode);
    this.stateDb.setMeta(NAVIGATION_BROWSE_MODE_META_KEY, normalized);
    return normalized;
  }

  getPinnedGroupCollapsedSync(): boolean {
    return this.stateDb.getMeta(NAVIGATION_PINNED_GROUP_COLLAPSED_META_KEY) === "1";
  }

  async setPinnedGroupCollapsed(collapsed: boolean): Promise<boolean> {
    // A repeated value commits nothing: the budget is one commit per change.
    if (this.getPinnedGroupCollapsedSync() !== collapsed) {
      this.stateDb.setMeta(NAVIGATION_PINNED_GROUP_COLLAPSED_META_KEY, collapsed ? "1" : "0");
    }
    return collapsed;
  }

  getAutomaticArchiveRetiredNoticeSeenSync(): boolean {
    return this.stateDb.getMeta(AUTOMATIC_ARCHIVE_RETIRED_NOTICE_META_KEY) === "1";
  }

  /** One commit, once per profile. */
  async markAutomaticArchiveRetiredNoticeSeen(): Promise<void> {
    if (!this.getAutomaticArchiveRetiredNoticeSeenSync()) {
      this.stateDb.setMeta(AUTOMATIC_ARCHIVE_RETIRED_NOTICE_META_KEY, "1");
    }
  }

  /** Whether any thread was ever archived in this profile. A new profile has
   * none, so it is not told about a sweep it never ran. */
  hasArchivedThreadsSync(): boolean {
    return this.stateDb.raw.prepare(
      `SELECT 1 FROM threads WHERE payload LIKE '%"archiveRetentionStartedAt"%' OR payload LIKE '%"archiveTombstonedAt"%' LIMIT 1`,
    ).get() !== undefined;
  }

  listRecentThreadLockNotes(): string[] {
    const raw = this.stateDb.getMeta(THREAD_LOCK_RECENT_NOTES_META_KEY);
    if (!raw) return [];
    try {
      return parseRecentThreadLockNotes(JSON.parse(raw));
    } catch {
      return [];
    }
  }

  async rememberRecentThreadLockNote(note: string): Promise<string[]> {
    // Saving the newest note again commits nothing.
    return this.writeRecentThreadLockNotes((current) => rememberRecentThreadLockNote(current, note));
  }

  async forgetRecentThreadLockNote(note: string): Promise<string[]> {
    // Removing a note that is already gone commits nothing.
    return this.writeRecentThreadLockNotes((current) => forgetRecentThreadLockNote(current, note));
  }

  private writeRecentThreadLockNotes(change: (current: string[]) => string[]): string[] {
    const current = this.listRecentThreadLockNotes();
    const next = change(current);
    if (next.length !== current.length || next.some((entry, index) => entry !== current[index])) {
      this.stateDb.setMeta(THREAD_LOCK_RECENT_NOTES_META_KEY, JSON.stringify(next));
    }
    return next;
  }

  async getDirectoryLaunchpad(params: {
    directoryKey: string;
  }): Promise<DirectoryLaunchpadOverlayState | undefined> {
    return this.readDirectoryLaunchpad(params.directoryKey);
  }

  private readDirectoryLaunchpad(directoryKey: string): DirectoryLaunchpadOverlayState | undefined {
    const row = this.stateDb.raw
      .prepare("SELECT payload FROM directory_launchpads WHERE directory_path = ?")
      .get(directoryKey) as { payload: string } | undefined;
    return row
      ? projectNavigationLaunchpadProviderSettings(
          JSON.parse(row.payload) as DirectoryLaunchpadOverlayState,
        )
      : undefined;
  }

  async listDirectoryLaunchpads(): Promise<DirectoryLaunchpadOverlayState[]> {
    const rows = this.stateDb.raw
      .prepare("SELECT payload FROM directory_launchpads ORDER BY updated_at DESC, directory_path ASC")
      .all() as { payload: string }[];
    return rows.map((r) =>
      projectNavigationLaunchpadProviderSettings(
        JSON.parse(r.payload) as DirectoryLaunchpadOverlayState,
      ),
    );
  }

  /**
   * A launchpad row can add a directory to the navigation index, and its
   * writes publish no event of their own. Listeners hear only writes that can
   * change the index's directory set, not every draft save.
   */
  onDirectoryLaunchpadsChanged(listener: () => void): () => void {
    this.directoryLaunchpadListeners.add(listener);
    return () => {
      this.directoryLaunchpadListeners.delete(listener);
    };
  }

  private notifyDirectoryLaunchpadsChanged(): void {
    for (const listener of this.directoryLaunchpadListeners) {
      listener();
    }
  }

  async upsertDirectoryLaunchpad(
    launchpad: DirectoryLaunchpadOverlayState,
  ): Promise<DirectoryLaunchpadOverlayState> {
    return (await this.mutateDirectoryLaunchpad(launchpad.directoryKey, (current) => {
      const next = {
        ...current,
        ...launchpad,
        // The edit identity belongs to the incoming snapshot, including older snapshots without one.
        draftEditId: launchpad.draftEditId,
        createdAt: current?.createdAt ?? launchpad.createdAt,
      };
      if (next.registeredAt != null) delete next.hiddenFromDirectoryList;
      return next;
    }))!;
  }

  /** Returning the current object leaves the row untouched. */
  async mutateDirectoryLaunchpad(
    directoryKey: string,
    change: (current: DirectoryLaunchpadOverlayState | undefined) => DirectoryLaunchpadOverlayState | undefined,
  ): Promise<DirectoryLaunchpadOverlayState | undefined> {
    let notify = false;
    const result = this.stateDb.raw.transaction(() => {
      const current = this.readDirectoryLaunchpad(directoryKey);
      const next = change(current);
      if (next === current) return current;
      if (next) this.writeDirectoryLaunchpad(next);
      else this.stateDb.raw.prepare("DELETE FROM directory_launchpads WHERE directory_path = ?").run(directoryKey);
      notify = !next || launchpadDirectoryIdentity(current) !== launchpadDirectoryIdentity(next);
      return next;
    }).immediate();
    if (notify) this.notifyDirectoryLaunchpadsChanged();
    return result;
  }

  /**
   * Atomically update profile-wide sticky launchpad defaults and one
   * directory's sticky launchpad row in a single SQLite commit. Skips any
   * write when neither changed.
   */
  async rememberLaunchpadStickyState(params: {
    defaultsPatch?: Partial<NavigationLaunchpadDefaults>;
    defaultsProvider?: string;
    directoryKey: string;
    updateDirectory: (
      current: DirectoryLaunchpadOverlayState | undefined,
    ) => DirectoryLaunchpadOverlayState | undefined;
  }): Promise<{
    defaults: NavigationLaunchpadDefaults;
    launchpad: DirectoryLaunchpadOverlayState | undefined;
  }> {
    let notify = false;
    const result = this.stateDb.raw.transaction(() => {
      let defaults = this.readLaunchpadDefaults();
      if (params.defaultsPatch && Object.keys(params.defaultsPatch).length > 0) {
        const nextDefaults = normalizeLaunchpadDefaults(
          applyNavigationLaunchpadDefaultsPatch(
            defaults,
            params.defaultsPatch,
            params.defaultsProvider ?? navigationLaunchpadProviderKey(defaults),
          ),
        );
        if (JSON.stringify(defaults) !== JSON.stringify(nextDefaults)) {
          this.writeLaunchpadDefaults(nextDefaults);
          defaults = nextDefaults;
        }
      }
      const current = this.readDirectoryLaunchpad(params.directoryKey);
      const next = params.updateDirectory(current);
      if (next !== current) {
        if (next) this.writeDirectoryLaunchpad(next);
        else this.stateDb.raw.prepare("DELETE FROM directory_launchpads WHERE directory_path = ?").run(params.directoryKey);
        notify = !next || launchpadDirectoryIdentity(current) !== launchpadDirectoryIdentity(next);
      }
      return { defaults, launchpad: next };
    }).immediate();
    if (notify) this.notifyDirectoryLaunchpadsChanged();
    return result;
  }

  private writeDirectoryLaunchpad(next: DirectoryLaunchpadOverlayState): void {
    const now = Date.now();
    this.stateDb.raw
      .prepare(
        `INSERT OR REPLACE INTO directory_launchpads(directory_path, payload, created_at, updated_at, settings_touched_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        next.directoryKey,
        JSON.stringify(next),
        next.createdAt ?? now,
        next.updatedAt ?? now,
        next.settingsTouchedAt ?? null,
      );
  }

  async removeDirectoryRegistration(params: {
    directoryKey: string;
    worktreeKeys?: readonly string[];
    caseAliasKeys?: readonly string[];
  }): Promise<void> {
    this.stateDb.raw.transaction(() => {
      const remove = this.stateDb.raw.prepare("DELETE FROM directory_launchpads WHERE directory_path = ?");
      const unpin = (key: string) => {
        const current = this.getDirectoryOverlay(key);
        if (current?.pinnedRank) {
          this.putDirectoryOverlay(key, { ...current, pinnedRank: undefined });
        }
      };
      const caseKeys = new Set(params.caseAliasKeys);
      if (caseKeys.size) caseKeys.add(params.directoryKey);
      else {
        remove.run(params.directoryKey);
        unpin(params.directoryKey);
      }
      const keys = new Set([...caseKeys, ...(params.worktreeKeys ?? [])]);
      if (!keys.size) return;
      const read = this.stateDb.raw.prepare("SELECT payload FROM directory_launchpads WHERE directory_path = ?");
      const hasDraft = this.stateDb.raw.prepare("SELECT 1 FROM composer_draft_latest WHERE scope_key = ? AND status = 'unsent'");
      const unregister = this.stateDb.raw.prepare("UPDATE directory_launchpads SET payload = json_remove(payload, '$.registeredAt') WHERE directory_path = ?");
      const hide = this.stateDb.raw.prepare(
        "UPDATE directory_launchpads SET payload = json_set(json_remove(payload, '$.registeredAt'), '$.hiddenFromDirectoryList', json('true')) WHERE directory_path = ?",
      );
      for (const key of keys) {
        const row = read.get(key) as { payload: string } | undefined;
        const launchpad = row ? JSON.parse(row.payload) as DirectoryLaunchpadOverlayState : undefined;
        const caseAlias = caseKeys.has(key);
        if (caseAlias) unpin(key);
        if (!launchpad || (!caseAlias && launchpad.registeredAt == null)) continue;
        // Check the current payload while removing the registration. The
        // compact index has no draft text and may predate a composer save.
        if (launchpad.prompt?.trim() || launchpad.imageAttachments?.length || launchpad.fileAttachments?.length
          || hasDraft.get(`launchpad:${key}`)) {
          (caseAlias ? hide : unregister).run(key);
        } else {
          remove.run(key);
        }
        if (!caseAlias) unpin(key);
      }
    })();
    this.notifyDirectoryLaunchpadsChanged();
  }

  async resetDirectoryLaunchpad(params: { directoryKey: string }): Promise<void> {
    const removed = this.stateDb.raw
      .prepare("DELETE FROM directory_launchpads WHERE directory_path = ?")
      .run(params.directoryKey);
    if (removed.changes > 0) {
      this.notifyDirectoryLaunchpadsChanged();
    }
  }

  /**
   * Before a viewer's drafts for a peer's directories named the peer, one row
   * under the owner's bare key held both that draft and this machine's own
   * draft for the same path. Which one wrote the text cannot be told.
   *
   * The first time this viewer opens the peer's draft, a copy of that text
   * (never its provider settings) seeds the peer's own row. The bare-key row
   * stays where it is: it is this machine's local draft from now on. A
   * marker beside the peer's other per-directory preferences keeps the copy
   * from happening twice, so a remote draft that was sent or discarded does
   * not come back. One commit per peer directory, once; none after that.
   */
  async adoptLegacyRemoteDirectoryLaunchpad(params: {
    instanceId: string;
    directoryKey: string;
    storageKey: string;
  }): Promise<DirectoryLaunchpadOverlayState | undefined> {
    const readLaunchpad = this.stateDb.raw.prepare(
      "SELECT payload FROM directory_launchpads WHERE directory_path = ?",
    );
    if (readLaunchpad.get(params.storageKey)) return undefined;
    return this.stateDb.raw.transaction(() => {
      if (readLaunchpad.get(params.storageKey)) return undefined;
      const overlay = this.readRemoteDirectoryOverlay(
        params.instanceId,
        params.directoryKey,
      );
      if (overlay?.legacyLaunchpadSettledAt !== undefined) return undefined;
      const now = Date.now();
      this.writeRemoteDirectoryOverlay(params.instanceId, {
        ...overlay,
        directoryKey: params.directoryKey,
        legacyLaunchpadSettledAt: now,
      });
      const legacyRow = readLaunchpad.get(params.directoryKey) as
        | { payload: string }
        | undefined;
      const legacy = legacyRow
        ? JSON.parse(legacyRow.payload) as DirectoryLaunchpadOverlayState
        : undefined;
      if (
        !legacy
        || (
          (legacy.prompt ?? "").trim().length === 0
          && (legacy.imageAttachments?.length ?? 0) === 0
          && (legacy.fileAttachments?.length ?? 0) === 0
        )
      ) {
        return undefined;
      }
      // Provider settings stay behind: the operator may have picked them
      // for this machine, and the peer may not run that provider.
      const adopted: DirectoryLaunchpadOverlayState = {
        directoryKey: params.storageKey,
        directoryKind: legacy.directoryKind,
        directoryLabel: legacy.directoryLabel,
        directoryPath: legacy.directoryPath,
        backend: legacy.backend,
        executionMode: legacy.executionMode,
        workMode: legacy.workMode,
        prompt: legacy.prompt,
        editorDocument: legacy.editorDocument,
        imageAttachments: legacy.imageAttachments,
        fileAttachments: legacy.fileAttachments,
        createdAt: legacy.createdAt ?? now,
        updatedAt: now,
      };
      this.stateDb.raw
        .prepare(
          `INSERT INTO directory_launchpads(directory_path, payload, created_at, updated_at, settings_touched_at)
           VALUES (?, ?, ?, ?, NULL)`,
        )
        .run(
          params.storageKey,
          JSON.stringify(adopted),
          adopted.createdAt,
          adopted.updatedAt,
        );
      return adopted;
    }).immediate();
  }

  readDirectoryGitStatusCacheEntry(
    directoryKey: string,
  ): DirectoryGitStatusCacheEntry | undefined {
    const row = this.stateDb.raw
      .prepare(
        `SELECT directory_key, directory_path, directory_updated_at, fetched_at, payload
         FROM directory_git_status
         WHERE directory_key = ?`,
      )
      .get(directoryKey) as
      | {
          directory_key: string;
          directory_path: string | null;
          directory_updated_at: number | null;
          fetched_at: number;
          payload: string | null;
        }
      | undefined;
    if (!row) {
      return undefined;
    }
    const gitStatus = parseDirectoryGitStatusCachePayload(row.payload);
    return {
      directoryKey: row.directory_key,
      ...(row.directory_path ? { directoryPath: row.directory_path } : {}),
      ...(row.directory_updated_at !== null
        ? { directoryUpdatedAt: row.directory_updated_at }
        : {}),
      fetchedAt: row.fetched_at,
      ...(gitStatus ? { gitStatus } : {}),
    };
  }

  async readDirectoryGitStatusCache(): Promise<
    Record<string, DirectoryGitStatusCacheEntry>
  > {
    const rows = this.stateDb.raw
      .prepare(
        `SELECT directory_key, directory_path, directory_updated_at, fetched_at, payload
         FROM directory_git_status`,
      )
      .all() as Array<{
        directory_key: string;
        directory_path: string | null;
        directory_updated_at: number | null;
        fetched_at: number;
        payload: string | null;
      }>;

    return Object.fromEntries(
      rows.map((row) => {
        const gitStatus = parseDirectoryGitStatusCachePayload(row.payload);
        const entry: DirectoryGitStatusCacheEntry = {
          directoryKey: row.directory_key,
          ...(row.directory_path ? { directoryPath: row.directory_path } : {}),
          ...(row.directory_updated_at !== null
            ? { directoryUpdatedAt: row.directory_updated_at }
            : {}),
          fetchedAt: row.fetched_at,
          ...(gitStatus ? { gitStatus } : {}),
        };
        return [entry.directoryKey, entry];
      }),
    );
  }

  async writeDirectoryGitStatusCacheEntry(
    entry: DirectoryGitStatusCacheEntry,
  ): Promise<void> {
    this.stateDb.raw
      .prepare(
        `INSERT OR REPLACE INTO directory_git_status(
           directory_key,
           directory_path,
           directory_updated_at,
           fetched_at,
           payload
         ) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        entry.directoryKey,
        entry.directoryPath ?? null,
        entry.directoryUpdatedAt ?? null,
        entry.fetchedAt,
        entry.gitStatus ? JSON.stringify(entry.gitStatus) : null,
      );
  }

  async readThreadGitWorkingStateCache(): Promise<
    Record<string, WorktreeGitWorkingStateCacheEntry>
  > {
    const rows = this.stateDb.raw
      .prepare(
        `SELECT worktree_path, fetched_at, payload
         FROM thread_git_working_state`,
      )
      .all() as Array<{
        worktree_path: string;
        fetched_at: number;
        payload: string | null;
      }>;

    return Object.fromEntries(
      rows.map((row) => {
        const gitWorkingState = parseThreadGitWorkingStatePayload(row.payload);
        const entry: WorktreeGitWorkingStateCacheEntry = {
          worktreePath: row.worktree_path,
          fetchedAt: row.fetched_at,
          ...(gitWorkingState ? { gitWorkingState } : {}),
        };
        return [entry.worktreePath, entry];
      }),
    );
  }

  async writeThreadGitWorkingStateCacheEntry(
    entry: WorktreeGitWorkingStateCacheEntry,
  ): Promise<void> {
    this.stateDb.raw
      .prepare(
        `INSERT OR REPLACE INTO thread_git_working_state(
           worktree_path,
           fetched_at,
           payload
         ) VALUES (?, ?, ?)`,
      )
      .run(
        entry.worktreePath,
        entry.fetchedAt,
        entry.gitWorkingState ? JSON.stringify(entry.gitWorkingState) : null,
      );
  }

  private readPrAutoDispatchIncident(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    prKey: string;
  }): PrAutoDispatchIncidentRow | undefined {
    return this.stateDb.raw
      .prepare(
        `SELECT attempt_count, active_kinds
         FROM pr_auto_dispatch_incidents
         WHERE backend = ? AND thread_id = ? AND pr_key = ?`,
      )
      .get(params.backend, params.threadId, params.prKey) as
        | PrAutoDispatchIncidentRow
      | undefined;
  }

  private readPrAutoDispatchBudget(params: {
    config: PrAutoDispatchBudgetConfig;
    now: number;
  }): PrAutoDispatchBudgetState {
    const row = this.stateDb.raw
      .prepare(
        `SELECT tokens, updated_at, paused_at
         FROM pr_auto_dispatch_budget
         WHERE scope = 'profile'`,
      )
      .get() as PrAutoDispatchBudgetRow | undefined;
    const { capacity, refillPerMinute } = this.getPrAutoDispatchBudgetLimits(
      params.config,
    );
    const previousTokens = Math.max(0, row?.tokens ?? capacity);
    const elapsedMs = Math.max(0, params.now - (row?.updated_at ?? params.now));
    return {
      ...(row?.paused_at !== null && row?.paused_at !== undefined
        ? { pausedAt: row.paused_at }
        : {}),
      tokens: Math.min(
        capacity,
        previousTokens + (elapsedMs * refillPerMinute) / 60_000,
      ),
    };
  }

  private writePrAutoDispatchBudget(params: {
    budget: PrAutoDispatchBudgetState;
    now: number;
  }): void {
    this.stateDb.raw
      .prepare(
        `INSERT INTO pr_auto_dispatch_budget(scope, tokens, updated_at, paused_at)
         VALUES ('profile', ?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET
           tokens = excluded.tokens,
           updated_at = excluded.updated_at,
           paused_at = excluded.paused_at`,
      )
      .run(
        params.budget.tokens,
        params.now,
        params.budget.pausedAt ?? null,
      );
  }

  private refundPrAutoDispatchBudgetReservation(params: {
    backend: ThreadOverlayState["backend"];
    config: PrAutoDispatchBudgetConfig;
    fingerprint: string;
    now: number;
    threadId: string;
  }): PrAutoDispatchBudgetState {
    const budget = this.readPrAutoDispatchBudget({
      config: params.config,
      now: params.now,
    });
    const reservation = this.stateDb.raw
      .prepare(
        `SELECT reserved_at
         FROM pr_auto_dispatch_budget_reservations
         WHERE backend = ? AND thread_id = ? AND fingerprint = ?`,
      )
      .get(
        params.backend,
        params.threadId,
        params.fingerprint,
      ) as PrAutoDispatchBudgetReservationRow | undefined;
    if (reservation) {
      this.stateDb.raw
        .prepare(
          `DELETE FROM pr_auto_dispatch_budget_reservations
           WHERE backend = ? AND thread_id = ? AND fingerprint = ?`,
        )
        .run(
          params.backend,
          params.threadId,
          params.fingerprint,
        );
      budget.tokens = Math.min(
        this.getPrAutoDispatchBudgetLimits(params.config).capacity,
        budget.tokens + 1,
      );
    }
    this.writePrAutoDispatchBudget({ budget, now: params.now });
    return budget;
  }

  private toPrAutoDispatchBudgetStatus(params: {
    budget: PrAutoDispatchBudgetState;
    config: PrAutoDispatchBudgetConfig;
  }): PrAutoDispatchBudgetStatus {
    const { capacity, refillPerMinute } = this.getPrAutoDispatchBudgetLimits(
      params.config,
    );
    return {
      availableTokens: Math.max(0, Math.floor(params.budget.tokens)),
      capacity,
      refillPerMinute,
      paused: params.budget.pausedAt !== undefined,
      ...(params.budget.pausedAt !== undefined
        ? { pausedAt: params.budget.pausedAt }
        : {}),
    };
  }

  private getPrAutoDispatchBudgetLimits(
    config: PrAutoDispatchBudgetConfig,
  ): Pick<PrAutoDispatchBudgetConfig, "capacity" | "refillPerMinute"> {
    return {
      capacity:
        Number.isFinite(config.capacity) && config.capacity > 0
          ? Math.floor(config.capacity)
          : 1,
      refillPerMinute:
        Number.isFinite(config.refillPerMinute) && config.refillPerMinute >= 0
          ? config.refillPerMinute
          : 0,
    };
  }

  private readThreadPrAutoDispatchPending(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
  }): PrAutoDispatchPendingRecord | undefined {
    const row = this.stateDb.raw
      .prepare(
        `SELECT payload
         FROM pr_auto_dispatch_claims INDEXED BY idx_pr_auto_dispatch_active_thread
         WHERE backend = ? AND thread_id = ?
           AND status IN ('pending', 'dispatching') AND status = 'pending'
         LIMIT 1`,
      )
      .get(params.backend, params.threadId) as { payload: string } | undefined;
    return row ? parsePrAutoDispatchPendingRecord(row.payload) : undefined;
  }

  private updatePrAutoDispatchClaimStatus(params: {
    backend: ThreadOverlayState["backend"];
    threadId: string;
    fingerprint: string;
    status: "attempt-limit" | "dispatched" | "failed";
    now: number;
  }): void {
    this.stateDb.raw
      .prepare(
        `UPDATE pr_auto_dispatch_claims
         SET status = ?, updated_at = ?
         WHERE backend = ? AND thread_id = ? AND fingerprint = ?`,
      )
      .run(
        params.status,
        params.now,
        params.backend,
        params.threadId,
        params.fingerprint,
      );
  }

  private getThread(threadKey: string): ThreadOverlayState | undefined {
    return this.codexEnvironmentLiveOutput.apply(threadKey, this.readStoredThread(threadKey));
  }

  private withCodexEnvironmentLiveOutput(overlay: ThreadOverlayState): ThreadOverlayState {
    return this.codexEnvironmentLiveOutput.apply(
      buildThreadIdentityKey(overlay.backend, overlay.threadId),
      overlay,
    );
  }

  private readThreadPayload(threadKey: string): (ThreadOverlayState & LegacyOverlayArrays) | undefined {
    const row = this.stateDb.raw
      .prepare("SELECT payload FROM threads WHERE thread_id = ?")
      .get(encodeThreadIdentityKeyForStorage(threadKey)) as { payload: string } | undefined;
    return row ? JSON.parse(row.payload) as ThreadOverlayState & LegacyOverlayArrays : undefined;
  }

  private readStoredThread(threadKey: string): ThreadOverlayState | undefined {
    const parsed = this.readThreadPayload(threadKey);
    if (!parsed) return undefined;
    // First touch of a row a one-time move has not reached yet.
    if (parsed.subAgents !== undefined) {
      this.subAgentTable.moveLegacyCards(encodeThreadIdentityKeyForStorage(threadKey));
      delete parsed.subAgents;
    }
    if (parsed.immutableUsageActivities !== undefined) {
      this.usageActivityTable.moveLegacyActivities(encodeThreadIdentityKeyForStorage(threadKey));
      delete parsed.immutableUsageActivities;
    }
    const overlay = normalizeThreadOverlayState(parsed);
    const pending = this.readThreadPrAutoDispatchPending({
      backend: overlay.backend,
      threadId: overlay.threadId,
    });
    return pending
      ? { ...overlay, prAutoDispatchPending: pending.pending }
      : overlay;
  }

  /** Private execution threads, which navigation never lists. */
  readManagedSubAgentThreadKeys(): ReadonlySet<string> {
    const keys = this.listManagedSubAgentThreadKeys();
    return keys === this.managedSubAgentThreadKeysCache?.keys ? new Set(keys) : keys;
  }

  /** Check private execution membership only for the named owner keys. */
  readManagedSubAgentThreadKeysForOwners(keys: readonly string[]): ReadonlySet<string> {
    this.scopedManagedMembership ??= prepareScopedManagedMembership(this.stateDb.raw);
    return this.scopedManagedMembership(keys);
  }

  /** Internal readers only probe membership. The public reader owns its result. */
  private listManagedSubAgentThreadKeys(): ReadonlySet<string> {
    // Transactions can reuse a generation after a savepoint rollback. Never
    // consume or publish the committed cache while reading such a snapshot.
    const generation = this.stateDb.raw.inTransaction ? undefined : (
      this.stateDb.raw.prepare(
        "SELECT generation FROM thread_navigation_relationship_generation WHERE singleton = 1",
      ).get() as { generation: number }
    ).generation;
    if (generation !== undefined && this.managedSubAgentThreadKeysCache?.generation === generation) {
      return this.managedSubAgentThreadKeysCache.keys;
    }
    // One statement reads card references, legacy payload references and
    // child flags from the same SQLite snapshot. Persistent triggers cover
    // older/shared-profile writers.
    const rows = this.stateDb.raw.prepare<[], [
      threadId: string, projection: string | null, grouped: number, backend: string | null, child: string | null,
    ]>(
      `SELECT thread_id, managed_children AS projection, grouped_subthread, NULL AS backend, NULL AS child
         FROM thread_navigation_relationships
       UNION ALL
       SELECT thread_id, NULL, 0, backend, monitor_thread_id
         FROM thread_sub_agents INDEXED BY thread_sub_agents_child
         WHERE monitor_thread_id IS NOT NULL`,
    ).raw().all();
    const groupedKeys = new Set<string>();
    const threadKeys = new Set<string>();
    // Busy parents can own many cards. Reuse decoded identities in this
    // rebuild and cap the scratch map independently of the profile size.
    const parents = new Map<string, NonNullable<ReturnType<typeof parseThreadIdentityKey>>>();
    for (const [threadId, projection, grouped, backend, child] of rows) {
      if (grouped === 1) groupedKeys.add(threadId);
      if (child !== null) {
        let parent = parents.get(threadId);
        if (!parent) {
          parent = parseThreadIdentityKey(threadId);
          if (parent && parents.size < 1024) parents.set(threadId, parent);
        }
        const key = managedChildKeyFromParent(parent, backend, child);
        if (key) threadKeys.add(key);
        continue;
      }
      if (projection) {
        for (const key of managedKeysFromLegacyProjection(projection)) {
          threadKeys.add(key);
        }
      }
    }
    // Ordinary grouped handoffs stay visible even when an older writer
    // recreates a stale native-worker card. Missing child overlays stay hidden.
    if (groupedKeys.size > 0) {
      for (const key of threadKeys) {
        // Built-in backend names are already their SQLite representation.
        // ACP and imported backend strings still use the exact legacy codec.
        const storageKey = key.startsWith("codex:") || key.startsWith("claude:")
          ? key : encodeThreadIdentityKeyForStorage(key);
        if (groupedKeys.has(storageKey)) threadKeys.delete(key);
      }
    }
    // Read the stamp BEFORE the rows: an intervening external commit may cause
    // one redundant rebuild next time, but can never stamp old rows as current.
    if (generation !== undefined) {
      this.managedSubAgentThreadKeysCache = { generation, keys: threadKeys };
    }
    return threadKeys;
  }

  /**
   * Returns every thread overlay whose JSON payload mentions
   * `codexEnvironmentRuntime`. The substring filter is done in SQL so a
   * large `threads` table with mostly non-Codex rows doesn't pay the
   * JSON.parse cost. Used by the startup cleanup pass that normalises
   * prior-session env-action state.
   */
  async listThreadOverlaysWithCodexEnvironmentRuntime(): Promise<
    ThreadOverlayState[]
  > {
    const rows = this.stateDb.raw
      .prepare(
        `SELECT payload FROM threads WHERE payload LIKE '%"codexEnvironmentRuntime"%'`,
      )
      .all() as Array<{ payload: string }>;
    const results: ThreadOverlayState[] = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload) as ThreadOverlayState;
        if (parsed.codexEnvironmentRuntime) {
          results.push(parsed);
        }
      } catch {
        // Defensive: skip malformed rows rather than abort the whole scan.
      }
    }
    return results;
  }

  async listThreadArchiveStates(): Promise<ThreadOverlayState[]> {
    const rows = this.stateDb.raw.prepare(
      `SELECT payload FROM threads WHERE payload LIKE '%"archiveRetentionStartedAt"%' OR payload LIKE '%"worktreeSnapshots"%'`,
    ).all() as Array<{ payload: string }>;
    // Fail closed: malformed metadata must not hide another thread sharing a recovery ref.
    return rows.map((row) => JSON.parse(row.payload) as ThreadOverlayState);
  }

  /**
   * The rows of `listThreadArchiveStates` that belong to these threads or
   * whose payload contains one of these snapshot refs as a JSON string: every
   * archive state that could name the threads or share a ref, without parsing
   * every row. Callers match fields themselves; extra rows are allowed.
   */
  async listThreadArchiveStatesFor(
    records: Array<{ backend: ThreadOverlayState["backend"]; threadId: string }>,
    snapshotRefs: string[],
  ): Promise<ThreadOverlayState[]> {
    const unique = [...new Set(snapshotRefs)];
    // A ref needing JSON escapes can be spelled more than one way once SQLite
    // rewrites a payload, so its text is not a reliable search key.
    if (unique.some((ref) => JSON.stringify(ref) !== `"${ref}"`)) return await this.listThreadArchiveStates();
    const refs = unique.map((ref) => `"${ref}"`);
    const keys = records.map((record) => encodeThreadIdentityKeyForStorage(buildThreadIdentityKey(record.backend, record.threadId)));
    const rows = this.stateDb.raw.prepare(`
      SELECT payload FROM threads
      WHERE (payload LIKE '%"archiveRetentionStartedAt"%' OR payload LIKE '%"worktreeSnapshots"%')
        AND (thread_id IN (SELECT value FROM json_each(?))
          OR EXISTS (SELECT 1 FROM json_each(?) AS ref WHERE instr(threads.payload, ref.value) > 0))
    `).all(JSON.stringify(keys), JSON.stringify(refs)) as Array<{ payload: string }>;
    // Fail closed, as the full listing does.
    return rows.map((row) => JSON.parse(row.payload) as ThreadOverlayState);
  }

  async observeArchivedThreads(
    records: Array<{ backend: ThreadOverlayState["backend"]; threadId: string }>,
    now: number,
    options?: { promoteSubthreads: boolean },
  ): Promise<ArchivedThreadAutomationRetirement[]> {
    if (records.length === 0) return [];
    // Most of a provider's archived inventory already has a retention date.
    // Keep those overlays and inactive automation payloads off the JS heap.
    // Check inside the write transaction so peer changes are visible before
    // deciding whether to run the existing retirement operations.
    const needsObservation = options?.promoteSubthreads ? undefined : this.stateDb.raw.prepare(`
      SELECT 1 WHERE NOT EXISTS (
        SELECT 1 FROM threads WHERE thread_id = @key
          AND json_type(payload, '$.archiveRetentionStartedAt') IS NOT NULL
          AND json_type(payload, '$.prAutoDispatchEnabled') IS NOT 'true'
      ) OR EXISTS (
        SELECT 1 FROM pr_status_watches
        WHERE backend = @backend AND thread_id = @threadId
          AND status IN ('watching', 'dispatching', 'pending_terminal', 'notifying_terminal')
      ) OR EXISTS (
        SELECT 1 FROM thread_dependencies
        WHERE backend = @backend AND thread_id = @threadId AND status IN ('waiting', 'ready', 'dispatching')
      ) OR EXISTS (
        SELECT 1 FROM pr_auto_dispatch_claims INDEXED BY idx_pr_auto_dispatch_active_thread
        WHERE backend = @backend AND thread_id = @threadId
          AND status IN ('pending', 'dispatching') AND status = 'pending'
      ) OR EXISTS (
        SELECT 1 FROM pr_auto_dispatch_candidates WHERE backend = @backend AND thread_id = @threadId
      )
    `);
    return this.stateDb.raw.transaction(() => {
      const retired: ArchivedThreadAutomationRetirement[] = [];
      for (const identity of records) {
        if (needsObservation && !needsObservation.get({
          ...identity, key: encodeThreadIdentityKeyForStorage(buildThreadIdentityKey(identity.backend, identity.threadId)),
        })) continue;
        const retirement = this.observeArchivedThread(identity, now, options);
        if (retirement) retired.push(retirement);
      }
      return retired;
    })();
  }

  private observeArchivedThread(
    { backend, threadId }: { backend: ThreadOverlayState["backend"]; threadId: string },
    now: number,
    options?: { promoteSubthreads: boolean },
  ): ArchivedThreadAutomationRetirement | undefined {
    const prWatchesChanged = this.retireThreadPrStatusWatches({ backend, threadId }, now) > 0;
    const dependencies = new ThreadDependencyStore(this.stateDb.raw).retireForArchivedThread({ backend, threadId }, now)
      .map(({ id, conditions }) => ({ id, conditions }));
    // Pending repairs have not reserved a budget. In-flight leases retain
    // ownership until their dispatcher refunds and retires them.
    const pendingRepair = this.readThreadPrAutoDispatchPending({ backend, threadId }) !== undefined;
    if (pendingRepair) {
      this.stateDb.raw.prepare(`UPDATE pr_auto_dispatch_claims SET status = 'cancelled', updated_at = ?
        WHERE backend = ? AND thread_id = ? AND status = 'pending'`).run(now, backend, threadId);
    }
    const repairCandidate = this.stateDb.raw.prepare(`SELECT 1 FROM pr_auto_dispatch_candidates WHERE backend = ? AND thread_id = ? LIMIT 1`).get(backend, threadId) !== undefined;
    if (repairCandidate) {
      this.stateDb.raw.prepare(`DELETE FROM pr_auto_dispatch_candidates WHERE backend = ? AND thread_id = ?`).run(backend, threadId);
    }
    if (options?.promoteSubthreads) this.promoteArchivedSubthreads({ backend, threadId });
    const key = buildThreadIdentityKey(backend, threadId);
    const current = this.getThread(key) ?? { backend, threadId, executionMode: "default" as const, extraLinkedDirectories: [] };
    const autoFixChanged = pendingRepair || repairCandidate || current.prAutoDispatchEnabled === true;
    if (current.archiveRetentionStartedAt === undefined || current.prAutoDispatchEnabled === true) {
      this.putThread(key, { ...current, archiveRetentionStartedAt: current.archiveRetentionStartedAt ?? now,
        ...(current.prAutoDispatchEnabled === true ? { prAutoDispatchEnabled: false } : {}),
      });
    }
    if (prWatchesChanged || autoFixChanged || dependencies.length > 0) {
      return { backend, threadId, prWatchesChanged, autoFixChanged, dependencies };
    }
  }

  /** Replace an archived tray row with its children before publishing its
   * removal. The nearest surviving ancestor keeps the depth-first tray order
   * intact, including when that ancestor is itself below the displayed root.
   * All relationship and order writes share one transaction. */
  private promoteArchivedSubthreads(identity: { backend: ThreadOverlayState["backend"]; threadId: string }): void {
    const key = buildThreadIdentityKey(identity.backend, identity.threadId);
    const archived = this.getThread(key);
    if (!archived?.parentThreadId || archived.parentThreadInstanceId) return;
    let parentBackend = archived.parentThreadBackend ?? identity.backend;
    let parentKey = buildThreadIdentityKey(parentBackend, archived.parentThreadId);
    let parent = this.getThread(parentKey);
    if (!parent && !archived.parentThreadBackend) {
      const candidates = this.readSubthreadParentCandidates(archived.parentThreadId);
      if (candidates.length !== 1) return;
      parent = candidates[0]!;
      parentBackend = parent.backend;
      parentKey = buildThreadIdentityKey(parent.backend, parent.threadId);
    }
    if (!parent || parentKey === key) return;
    let insertionId = identity.threadId;
    const seen = new Set([key]);
    while (parent.archiveRetentionStartedAt !== undefined || parent.archiveTombstonedAt !== undefined) {
      if (seen.has(parentKey) || !parent.parentThreadId || parent.parentThreadInstanceId) return;
      seen.add(parentKey);
      insertionId = parent.threadId;
      parentBackend = parent.parentThreadBackend ?? parent.backend;
      parentKey = buildThreadIdentityKey(parentBackend, parent.parentThreadId);
      parent = this.getThread(parentKey);
      if (!parent) return;
    }
    const children = this.readLocalSubthreadChildren(identity);
    const ordered = this.orderStoredSubthreads(archived, children);
    const promotedIds = new Set(ordered.map((child) => child.id));
    // Materialize the complete prior order, including legacy unranked
    // siblings. Appending promoted rows would move them behind those siblings.
    const siblings = this.readLocalSubthreadChildren({ backend: parentBackend, threadId: parent.threadId }, insertionId);
    // Saved ranks can also name remotely owned siblings, whose overlays are
    // absent here. Keep those slots while filling in legacy local ranks.
    const saved = new Set(parent.subthreadOrder ?? []);
    const order = [...saved, ...this.orderStoredSubthreads(parent, siblings)
      .map((child) => child.id).filter((id) => !saved.has(id))]
      .filter((id) => !promotedIds.has(id));
    const index = order.indexOf(insertionId);
    order.splice(index < 0 ? order.length : index, index < 0 ? 0 : 1, ...promotedIds);
    for (const { state: child } of ordered) {
      this.putThread(buildThreadIdentityKey(child.backend, child.threadId), {
        ...child, parentThreadId: parent.threadId, parentThreadBackend: parentBackend,
      });
    }
    if (JSON.stringify(order) !== JSON.stringify(parent.subthreadOrder ?? [])) {
      this.putThread(parentKey, { ...parent, subthreadOrder: order });
    }
    if (promotedIds.size) {
      this.putThread(key, { ...archived, subthreadOrder: archived.subthreadOrder?.filter((id) => !promotedIds.has(id)) });
    }
  }

  readArchiveSubthreadChildren(identity: { backend: AppServerBackendKind; threadId: string }): NavigationThreadSummary[] {
    const parent = this.getThread(buildThreadIdentityKey(identity.backend, identity.threadId));
    const children = this.readLocalSubthreadChildren(identity);
    const summaries = new Map<string, NavigationThreadSummary>();
    for (const backend of new Set(children.map((child) => child.backend))) {
      const row = this.stateDb.raw.prepare(`SELECT payload FROM provider_thread_snapshots
        WHERE backend = ? AND schema_version = 1`).get(backend) as { payload: string } | undefined;
      if (!row) continue;
      for (const summary of JSON.parse(row.payload) as NavigationThreadSummary[]) {
        summaries.set(buildThreadIdentityKey(backend, summary.id), summary);
      }
    }
    return this.orderStoredSubthreads(parent ?? { ...identity, executionMode: "default", extraLinkedDirectories: [] }, children)
      .map(({ state, createdAt }) => ({
        title: state.threadId, titleSource: "derived" as const, linkedDirectories: [], inbox: { inInbox: false },
        ...summaries.get(buildThreadIdentityKey(state.backend, state.threadId)),
        ...state, id: state.threadId, source: state.backend, createdAt,
      }));
  }

  /** Preserve direct-child slots before any peer can publish new membership. */
  prepareArchiveSubthreadPromotion(promotion: ArchiveSubthreadPromotion, instanceId: string): void {
    this.stateDb.raw.transaction(() => {
      this.applyArchiveSubthreadPromotion({ ...promotion, dryRun: true }, instanceId);
      const { backend, threadId } = promotion.archived;
      const key = buildThreadIdentityKey(backend, threadId);
      const current = this.getThread(key) ?? { backend, threadId, executionMode: "default" as const, extraLinkedDirectories: [] };
      const order = promotion.children.map(({ ref }) => ref.threadId);
      // Materialize legacy ranks once before the first peer commit. They are
      // also the recovery slots when an owner event races a transport failure.
      if (JSON.stringify(current.subthreadOrder ?? []) !== JSON.stringify(order)) {
        this.putThread(key, { ...current, subthreadOrder: order });
      }
      promotion.expectedChildOrder = order;
    })();
  }

  /** One commit per participating owner, including cached membership and ranks.
   * Never create a threads overlay for a row owned by another instance. */
  applyArchiveSubthreadPromotion(promotion: ArchiveSubthreadPromotion, instanceId: string): {
    threadIds: string[];
    remoteMountsChanged: boolean;
  } {
    const { archived, anchor, parent, children } = promotion;
    const parentKey = parent && buildThreadIdentityKey(parent.backend, parent.threadId);
    const selectPin = this.stateDb.raw.prepare(`SELECT payload, revoked_at FROM remote_thread_pins
      WHERE instance_id = ? AND backend = ? AND thread_id = ?`);
    const readPin = (owner: string, backend: AppServerBackendKind, id: string) =>
      selectPin.get(owner, backend, id) as { payload: string; revoked_at: number | null } | undefined;
    const livePinPayload = (row: ReturnType<typeof readPin>) => row?.revoked_at === null
      ? JSON.parse(row.payload) as { summary?: NavigationThreadSummary; instanceLabel: string; pinnedVia?: RemoteThreadPin["pinnedVia"] }
      : undefined;
    const pinPayload = (owner: string, backend: AppServerBackendKind, id: string) => livePinPayload(readPin(owner, backend, id));
    const matches = (state: { parentThreadId?: string; parentThreadBackend?: AppServerBackendKind; parentThreadInstanceId?: string },
      owner: string, destination: typeof parent): boolean => destination === null ? !state.parentThreadId
      : state.parentThreadId === destination.threadId
        && (state.parentThreadBackend ?? archived.backend) === destination.backend
        && state.parentThreadInstanceId === (destination.instanceId === owner ? undefined : destination.instanceId);
    const patch = (summary: NavigationThreadSummary, owner: string): NavigationThreadSummary => ({
      ...summary, parentThreadId: parent?.threadId, parentThreadBackend: parent?.backend,
      parentThreadInstanceId: parent && parent.instanceId !== owner ? parent.instanceId : undefined,
    });
    return this.stateDb.raw.transaction(() => {
      if (archived.instanceId === instanceId) {
        const current = this.getThread(buildThreadIdentityKey(archived.backend, archived.threadId));
        const expected = promotion.expectedParent;
        if (expected === null ? Boolean(current?.parentThreadId)
          : current?.parentThreadId !== expected.threadId
            || (current.parentThreadBackend ?? archived.backend) !== expected.backend
            || current.parentThreadInstanceId !== expected.instanceId) {
          throw new Error("Thread grouping changed before archive. Refresh the group and try again.");
        }
        const local = this.readLocalSubthreadChildren(archived).map((child) => `${instanceId}:${child.backend}:${child.threadId}`);
        const remoteRows = this.stateDb.raw.prepare(`SELECT instance_id, backend, thread_id, payload FROM remote_thread_pins
          WHERE revoked_at IS NULL AND CASE WHEN json_valid(payload)
            THEN json_extract(payload, '$.summary.parentThreadId') = ?
              AND json_extract(payload, '$.summary.parentThreadInstanceId') = ? END`)
          .all(archived.threadId, instanceId) as { instance_id: string; backend: AppServerBackendKind; thread_id: string; payload: string }[];
        const remote = remoteRows.filter(({ payload }) => {
          const summary = (JSON.parse(payload) as { summary: NavigationThreadSummary }).summary;
          return (summary.parentThreadBackend ?? summary.source) === archived.backend && summary.archivedAt === undefined;
        }).map((row) => `${row.instance_id}:${row.backend}:${row.thread_id}`);
        const actual = new Set([...local, ...remote]);
        const planned = new Set(children.map(({ ref }) => `${remotePinInstanceId(ref)}:${ref.backend}:${ref.threadId}`));
        // Owner events may already have refreshed a planned child's cached
        // parent to the destination. Its guarded owner mutation is replayable;
        // only an unexpected new source member invalidates this boundary.
        if ([...actual].some((identity) => !planned.has(identity))
          || JSON.stringify(current?.subthreadOrder ?? []) !== JSON.stringify(promotion.expectedChildOrder)) {
          throw new Error("Thread children changed before archive. Refresh the group and try again.");
        }
      }
      const localChildren = children.filter(({ ref }) => remotePinInstanceId(ref) === instanceId);
      for (const { ref } of localChildren) {
        const current = this.getThread(buildThreadIdentityKey(ref.backend, ref.threadId));
        if (!current || current.archiveRetentionStartedAt !== undefined || current.archiveTombstonedAt !== undefined
          || (!matches(current, instanceId, archived) && !matches(current, instanceId, parent))) {
          throw new Error("Thread parent changed. Refresh the group before archiving.");
        }
      }
      const ownParent = parent?.instanceId === instanceId ? this.getThread(parentKey!) : undefined;
      for (const { ref } of children) {
        const owner = remotePinInstanceId(ref);
        if (owner === instanceId) continue;
        const cached = pinPayload(owner, ref.backend, ref.threadId)?.summary;
        if (cached && !matches(cached, owner, archived) && !matches(cached, owner, parent)) {
          throw new Error("Cached thread parent changed. Refresh the group before archiving.");
        }
      }
      if (parent?.instanceId === instanceId) {
        const archivedState = anchor.instanceId === instanceId
          ? this.getThread(buildThreadIdentityKey(anchor.backend, anchor.threadId))
          : pinPayload(anchor.instanceId, anchor.backend, anchor.threadId)?.summary;
        if (!ownParent || ownParent.archiveRetentionStartedAt !== undefined || ownParent.archiveTombstonedAt !== undefined
          || !archivedState || !matches(archivedState, anchor.instanceId, parent)) {
          throw new Error("The surviving ancestor or archived row changed. Refresh the group before archiving.");
        }
      }
      // The ancestor may have committed even when its acknowledgment or the
      // source's final commit was lost. Its existing ranks, including newer
      // manual moves, then supersede this request's original anchor slot.
      const preserveParentOrder = ownParent?.subthreadOrder
        && !ownParent.subthreadOrder.includes(anchor.threadId)
        && children.every(({ ref }) => {
          const owner = remotePinInstanceId(ref);
          const state = owner === instanceId ? this.getThread(buildThreadIdentityKey(ref.backend, ref.threadId))
            : pinPayload(owner, ref.backend, ref.threadId)?.summary;
          return ownParent.subthreadOrder!.includes(ref.threadId) && state && matches(state, owner, parent);
        });
      if (promotion.dryRun) return { threadIds: ownParent?.subthreadOrder ?? [], remoteMountsChanged: false };
      for (const { ref } of localChildren) {
        const current = this.getThread(buildThreadIdentityKey(ref.backend, ref.threadId))!;
        if (matches(current, instanceId, parent)) continue;
        this.setThreadParentState({ backend: ref.backend, threadId: ref.threadId,
          parentThreadId: parent?.threadId ?? null, parentThreadBackend: parent?.backend,
          parentThreadInstanceId: parent?.instanceId === instanceId ? undefined : parent?.instanceId,
          expectedParent: { threadId: archived.threadId, backend: archived.backend,
            instanceId: archived.instanceId === instanceId ? undefined : archived.instanceId } });
      }
      const writePin = this.stateDb.raw.prepare(`INSERT INTO remote_thread_pins(instance_id, backend, thread_id, added_at, payload)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(instance_id, backend, thread_id) DO UPDATE SET payload = excluded.payload`);
      let remoteMountsChanged = false;
      for (const entry of children) {
        const owner = remotePinInstanceId(entry.ref);
        if (owner === instanceId) continue;
        const row = readPin(owner, entry.ref.backend, entry.ref.threadId);
        const existing = livePinPayload(row);
        if (!existing && !ownParent) continue;
        // Cached summaries retain the relationship as expressed on the child
        // owner, even when the viewer owns the destination parent.
        const next = { ...existing, instanceLabel: existing?.instanceLabel ?? entry.instanceLabel,
          pinnedVia: existing?.pinnedVia ?? "child", summary: patch(entry.summary, owner) };
        if (JSON.stringify(existing) !== JSON.stringify(next)) {
          const result = writePin.run(owner, entry.ref.backend, entry.ref.threadId, Date.now(), JSON.stringify(next));
          remoteMountsChanged ||= !row && result.changes > 0;
        }
      }
      if (parent && parent.instanceId !== instanceId && promotion.parentSummary && localChildren.length) {
        const row = readPin(parent.instanceId, parent.backend, parent.threadId);
        if (!row || row.revoked_at !== null) {
          const result = writePin.run(parent.instanceId, parent.backend, parent.threadId, Date.now(), JSON.stringify({
            instanceLabel: promotion.parentInstanceLabel ?? parent.instanceId, pinnedVia: "companion", summary: promotion.parentSummary,
          }));
          remoteMountsChanged ||= !row && result.changes > 0;
        }
      }
      if (archived.instanceId === instanceId) {
        const key = buildThreadIdentityKey(archived.backend, archived.threadId);
        const current = this.getThread(key);
        const ids = new Set(children.map(({ ref }) => ref.threadId));
        const order = current?.subthreadOrder?.filter((id) => !ids.has(id));
        if (current && JSON.stringify(order) !== JSON.stringify(current.subthreadOrder)) {
          this.putThread(key, { ...current, subthreadOrder: order });
        }
      }
      if (!ownParent) return { threadIds: [], remoteMountsChanged };
      if (preserveParentOrder) return { threadIds: ownParent.subthreadOrder!, remoteMountsChanged };
      // Materialize the owner's current order, preserving unloaded remote slots.
      const saved = new Set(ownParent.subthreadOrder ?? []);
      const remoteRows = this.stateDb.raw.prepare(`SELECT payload FROM remote_thread_pins
        WHERE revoked_at IS NULL AND CASE WHEN json_valid(payload)
          THEN json_extract(payload, '$.summary.parentThreadId') = ?
            AND json_extract(payload, '$.summary.parentThreadInstanceId') = ? END`)
        .all(parent!.threadId, instanceId) as { payload: string }[];
      const remoteSiblings = remoteRows.map(({ payload }) => (JSON.parse(payload) as { summary: NavigationThreadSummary }).summary)
        .filter((summary) => (summary.parentThreadBackend ?? summary.source) === parent!.backend
          && (summary.archivedAt === undefined || summary.id === anchor.threadId));
      const siblings = [...this.readArchiveSubthreadChildren(parent!), ...remoteSiblings];
      const prior = [...saved, ...sortSubthreadSummaries(ownParent, siblings).map(({ id }) => id).filter((id) => !saved.has(id))];
      const promotedIds = children.map(({ ref }) => ref.threadId);
      const promoted = new Set(promotedIds);
      const order = prior.filter((id) => !promoted.has(id));
      const index = order.indexOf(anchor.threadId);
      order.splice(index < 0 ? order.length : index, index < 0 ? 0 : 1, ...promotedIds);
      if (JSON.stringify(order) !== JSON.stringify(ownParent.subthreadOrder)) {
        this.putThread(parentKey!, { ...ownParent, subthreadOrder: order });
      }
      return { threadIds: order, remoteMountsChanged };
    })();
  }

  private readSubthreadParentCandidates(threadId: string): ThreadOverlayState[] {
    const rows = this.stateDb.raw.prepare(`
      SELECT payload FROM threads
      WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$.threadId') = ? END
    `).all(threadId) as { payload: string }[];
    return rows.map(({ payload }) => normalizeThreadOverlayState(JSON.parse(payload) as ThreadOverlayState));
  }

  private readLocalSubthreadChildren(
    identity: { backend: ThreadOverlayState["backend"]; threadId: string },
    includeArchivedId?: string,
  ): ThreadOverlayState[] {
    const rows = this.stateDb.raw.prepare(`
      SELECT payload FROM threads
      WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$.parentThreadId') = ?
        AND json_extract(payload, '$.parentThreadInstanceId') IS NULL END
    `).all(identity.threadId) as { payload: string }[];
    const candidates = this.readSubthreadParentCandidates(identity.threadId);
    const unambiguousParent = candidates.length === 1 && candidates[0]!.backend === identity.backend;
    return rows.map(({ payload }) => normalizeThreadOverlayState(JSON.parse(payload) as ThreadOverlayState))
      .filter((child) => this.namesSubthreadParentBackend(child, identity.backend, unambiguousParent)
        && (child.threadId === includeArchivedId
          || (child.archiveTombstonedAt === undefined && child.archiveRetentionStartedAt === undefined)));
  }

  private orderStoredSubthreads(parent: ThreadOverlayState, children: ThreadOverlayState[]) {
    const ranked = new Set(parent.subthreadOrder ?? []);
    const createdAt = new Map<string, number>();
    // Saved order is authoritative. Only old, unranked links need the
    // provider snapshot's creation times to reproduce the tray fallback.
    for (const backend of new Set(children.filter((child) => !ranked.has(child.threadId)).map((child) => child.backend))) {
      const rows = this.stateDb.raw.prepare(`
        SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.createdAt') AS created_at
        FROM provider_thread_snapshots, json_each(payload)
        WHERE backend = ? AND schema_version = 1
      `).all(backend) as { id: string; created_at: number | null }[];
      for (const row of rows) if (row.created_at !== null) createdAt.set(buildThreadIdentityKey(backend, row.id), row.created_at);
    }
    return sortSubthreadSummaries(parent, children.map((child) => ({
      state: child, id: child.threadId,
      createdAt: createdAt.get(buildThreadIdentityKey(child.backend, child.threadId)) ?? child.handoffOrigin?.createdAt,
    })));
  }

  async forgetThreadArchiveStates(records: Array<{ backend: ThreadOverlayState["backend"]; threadId: string }>): Promise<void> {
    if (!records.length) return;
    this.stateDb.raw.transaction(() => {
      const remove = this.stateDb.raw.prepare("DELETE FROM threads WHERE thread_id = ?");
      const storageKeys = records.map((record) => encodeThreadIdentityKeyForStorage(buildThreadIdentityKey(record.backend, record.threadId)));
      for (const storageKey of storageKeys) remove.run(storageKey);
      const codexThreadIds = records
        .filter((record) => record.backend === "codex")
        .map((record) => record.threadId);
      if (
        codexThreadIds.length > 0
        && this.stateDb.raw.prepare("SELECT 1 FROM codex_artifact_cursors LIMIT 1").get()
      ) {
        this.stateDb.raw
          .prepare("DELETE FROM codex_artifact_cursors WHERE thread_id IN (SELECT value FROM json_each(?))")
          .run(JSON.stringify(codexThreadIds));
      }
      // Explicit, not a trigger: with recursive_triggers on, INSERT OR REPLACE
      // fires delete triggers, which would erase a live thread's cards.
      this.subAgentTable.deleteForThreads(storageKeys);
      this.usageActivityTable.deleteForThreads(storageKeys);
      forgetWorkflowForgeBindings(this.stateDb, records);
    })();
    this.navigationOverlayCache = undefined;
  }

  private putThread(threadKey: string, state: ThreadOverlayState): void {
    // Execution-mode queue fields are registry-memory state. PR auto-dispatch
    // pending state is durable too, but its transactional claim table is the
    // source of truth; never duplicate either category in overlay JSON.
    const {
      queuedExecutionMode: _queuedExecutionMode,
      queuedNativeMode: _queuedNativeMode,
      queuedExecutionModeAt: _queuedExecutionModeAt,
      prAutoDispatchPending: _prAutoDispatchPending,
      lastTurnFailedAt: _lastTurnFailedAt,
      // Cards and usage activities are rows in their own tables, never
      // overlay JSON.
      subAgents: _subAgents,
      immutableUsageActivities: _immutableUsageActivities,
      ...persistable
    } = state as ThreadOverlayState & LegacyOverlayArrays;
    const storageKey = encodeThreadIdentityKeyForStorage(threadKey);
    // Rewriting a row a one-time move has not reached would drop its array.
    this.subAgentTable.moveLegacyCards(storageKey);
    this.usageActivityTable.moveLegacyActivities(storageKey);
    const navigationCache = this.navigationOverlayCache;
    const previousThreadChanges = navigationCache ? sqliteThreadChangeVersion(this.stateDb.raw) : undefined;
    // Preserve the rowid and overflow chain. REPLACE deletes and reinserts
    // the row, rewriting indexes and freelist pages even for one watermark.
    // The conflict UPDATE also avoids an existence-check race with another
    // profile writer, and a failed UPDATE statement on each new thread.
    const db = this.stateDb.raw;
    if (this.putThreadStatement?.prepare !== db.prepare) {
      this.putThreadStatement = {
        // Only its identity is kept, never called unbound.
        prepare: Reflect.get(db, "prepare"),
        statement: db.prepare(
          `INSERT INTO threads(thread_id, directory_path, last_seen_at, dismissed_at, snoozed_until, payload)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(thread_id) DO UPDATE SET
             directory_path = excluded.directory_path,
             last_seen_at = excluded.last_seen_at,
             dismissed_at = excluded.dismissed_at,
             snoozed_until = excluded.snoozed_until,
             payload = excluded.payload`,
        ),
      };
    }
    this.putThreadStatement.statement.run(
      storageKey,
      (persistable as Record<string, unknown>).directoryPath as string ?? null,
      persistable.lastSeenAt ?? null,
      persistable.dismissedAt ?? null,
      persistable.snoozedUntil ?? null,
      JSON.stringify(persistable),
    );
    this.evictNavigationOverlayCacheKeys([storageKey], previousThreadChanges);
  }

  private evictNavigationOverlayCacheKeys(
    storageKeys: readonly string[],
    previousThreadChanges: number | undefined,
  ): void {
    const navigationCache = this.navigationOverlayCache;
    if (!navigationCache || this.stateDb.raw.inTransaction || previousThreadChanges === undefined
      || navigationCache.threadChanges !== previousThreadChanges || !storageKeys.length) {
      return;
    }
    const threadChanges = sqliteThreadChangeVersion(this.stateDb.raw);
    if (threadChanges !== previousThreadChanges + storageKeys.length) {
      return;
    }
    for (const storageKey of storageKeys) {
      const compact = navigationCache.rows.get(storageKey);
      if (navigationCache.rows.delete(storageKey)) {
        navigationCache.bytes -= Buffer.byteLength(storageKey, "utf8") + Buffer.byteLength(compact ?? "", "utf8");
      }
    }
    navigationCache.threadChanges = threadChanges;
  }

  private getBackend(
    scope: string,
  ): { knownThreadKeys: string[]; lastSnapshotHash?: string } | undefined {
    const state = this.readBackendForProjection(scope);
    return state && { ...state, knownThreadKeys: [...state.knownThreadKeys] };
  }

  private readBackendForProjection(scope: string): { knownThreadKeys: string[]; lastSnapshotHash?: string } | undefined {
    const db = this.stateDb.raw;
    // Transaction snapshots and rolled-back values must never certify a cache.
    if (db.inTransaction) this.backendReadCache = undefined;
    const backendChanges = sqliteBackendChangeVersion(db);
    const dataVersion = db.pragma("data_version", { simple: true }) as number;
    const cache = this.backendReadCache;
    if (cache && cache.scope === scope && cache.dataVersion === dataVersion
      && cache.backendChanges === backendChanges) {
      return cache.state;
    }
    const row = db.prepare(READ_NAVIGATION_BACKEND_METADATA).get(scope) as {
      known_thread_keys: string;
      snapshot_hash: string | null;
    } | undefined;
    const normalized = row && {
      lastSnapshotHash: row.snapshot_hash ?? undefined,
      knownThreadKeys: (JSON.parse(row.known_thread_keys) as string[]).map((threadKey) =>
        normalizeThreadIdentityKey(threadKey) ?? threadKey
      ),
    };
    // Retain only one scope, including absent rows. Sample versions before the
    // SELECT so an external commit racing the read forces a later refresh.
    if (!db.inTransaction) {
      this.backendReadCache = { scope, dataVersion, backendChanges, state: normalized };
    }
    return normalized;
  }

  private putBackend(
    scope: string,
    state: { knownThreadKeys: string[]; lastSnapshotHash?: string },
  ): void {
    this.stateDb.raw
      .prepare("INSERT OR REPLACE INTO backends(scope, payload) VALUES (?, ?)")
      .run(scope, JSON.stringify({
        ...state,
        knownThreadKeys: state.knownThreadKeys.map(
          encodeThreadIdentityKeyForStorage,
        ),
      }));
  }

  private readLaunchpadDefaults(): NavigationLaunchpadDefaults {
    const defaults: Record<string, unknown> = {};
    const rows = this.stateDb.raw
      .prepare("SELECT key, value FROM launchpad_defaults")
      .all() as { key: string; value: string }[];
    for (const row of rows) {
      defaults[row.key] = JSON.parse(row.value);
    }
    const hasRows = Object.keys(defaults).length > 0;
    const parsed = (
      hasRows
        ? defaults
        // Include empty providerSettings so callers know no executionMode has
        // been explicitly chosen yet (config.toml defaults still win). Reading
        // an empty table must never trigger a write.
        : {
            backend: "codex",
            executionMode: resolveDefaultLaunchpadExecutionMode("codex"),
            providerSettings: {},
          }
    ) as NavigationLaunchpadDefaults;
    const normalized = normalizeLaunchpadDefaults(parsed);
    if (hasRows && JSON.stringify(parsed) !== JSON.stringify(normalized)) {
      this.writeLaunchpadDefaults(normalized);
    }
    return hasRows ? normalized : { ...normalized, providerSettings: {} };
  }

  private writeLaunchpadDefaults(defaults: NavigationLaunchpadDefaults): void {
    const normalizedDefaults = normalizeLaunchpadDefaults(defaults);
    const deleteStmt = this.stateDb.raw.prepare("DELETE FROM launchpad_defaults");
    const insertStmt = this.stateDb.raw.prepare(
      "INSERT OR REPLACE INTO launchpad_defaults(key, value) VALUES (?, ?)",
    );
    const write = this.stateDb.raw.transaction(() => {
      deleteStmt.run();
      for (const [key, value] of Object.entries(normalizedDefaults)) {
        if (value !== undefined) {
          insertStmt.run(key, JSON.stringify(value));
        }
      }
    });
    write();
  }

  private readAllDirectoryLaunchpads(): Record<string, DirectoryLaunchpadOverlayState> {
    const rows = this.stateDb.raw
      .prepare("SELECT directory_path, payload FROM directory_launchpads")
      .all() as { directory_path: string; payload: string }[];
    return Object.fromEntries(
      rows.map((r) => [
        r.directory_path,
        projectNavigationLaunchpadProviderSettings(
          JSON.parse(r.payload) as DirectoryLaunchpadOverlayState,
        ),
      ]),
    );
  }

  /**
   * Directory pin persistence helpers (Unit B). Mirror `getThread` /
   * `putThread` / `readAllDirectoryLaunchpads`: a single JSON
   * `payload` column keyed by `directory_key`, INSERT OR REPLACE on
   * write. The `directoryKey` is duplicated inside the payload so
   * `readAllDirectoryOverlays` can return a self-contained
   * `DirectoryOverlayState` without re-deriving the key.
   */
  private getDirectoryOverlay(directoryKey: string): DirectoryOverlayState | undefined {
    const row = this.stateDb.raw
      .prepare("SELECT payload FROM directory_overlay WHERE directory_key = ?")
      .get(directoryKey) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as DirectoryOverlayState) : undefined;
  }

  private putDirectoryOverlay(
    directoryKey: string,
    state: DirectoryOverlayState,
  ): void {
    this.stateDb.raw
      .prepare(
        `INSERT OR REPLACE INTO directory_overlay(directory_key, payload)
         VALUES (?, ?)`,
      )
      .run(directoryKey, JSON.stringify(state));
  }

  private readAllDirectoryOverlaysSync(): Record<string, DirectoryOverlayState> {
    const rows = this.stateDb.raw
      .prepare("SELECT directory_key, payload FROM directory_overlay")
      .all() as { directory_key: string; payload: string }[];
    return Object.fromEntries(
      rows.map((r) => [r.directory_key, JSON.parse(r.payload) as DirectoryOverlayState]),
    );
  }

  private boundPrecedingThreadUsageSync(
    input: ThreadUsageLineRecord,
    ledgerVersions?: ReadonlyMap<string, number>,
    stagedBoundaryMemos?: Map<string, {
      turnId: string;
      baseline: number;
      cumulativeTotalTokens: number;
      totalTokensPositive: boolean;
      ledgerVersion: number;
      dataVersion: number;
    }>,
  ): boolean {
    if (this.readProtectedThreadUsageSync(input)) {
      return false;
    }
    const line = this.readThreadUsageLineSync(input.usageLineId) ?? input;
    if (
      line.backend === "codex" && line.scope === "turn" && line.turnId
      && line.status !== "superseded" && line.turnUsageAttributed !== false
      && line.cumulativeTotalTokens !== undefined
      && line.cumulativeTotalTokens >= line.totalTokens
    ) {
      const db = this.stateDb.raw;
      const baseline = line.cumulativeTotalTokens - line.totalTokens;
      const totalTokensPositive = line.totalTokens > 0;
      const memoKey = `${line.provider}\0${line.backend}\0${line.threadId}`;
      const currentLedgerVersion = ledgerVersions ? (ledgerVersions.get(line.threadId) ?? 0) : undefined;
      const dataVersion = currentLedgerVersion !== undefined
        ? (db.pragma("data_version", { simple: true }) as number)
        : undefined;
      if (currentLedgerVersion !== undefined && dataVersion !== undefined) {
        const memo = stagedBoundaryMemos?.get(memoKey) ?? this.codexUsageBoundaryMemo.get(memoKey);
        if (
          memo
          && memo.turnId === line.turnId
          && memo.ledgerVersion === currentLedgerVersion
          && memo.dataVersion === dataVersion
          && baseline <= memo.baseline
          && (
            memo.totalTokensPositive
            || (!totalTokensPositive && line.cumulativeTotalTokens <= memo.cumulativeTotalTokens)
          )
        ) {
          return false;
        }
      }
      // The successor's per-turn delta excludes this durable cumulative
      // prefix. Finalize only non-overlapping, attributed turn aggregates;
      // elapsed time, turn ids, and replay order are not ordering evidence.
      const predecessor = prepareSqliteRead(
        db,
        `SELECT 1 FROM thread_usage_lines l
         WHERE provider = ? AND backend = ? AND thread_id = ? AND turn_id != ?
           AND scope = 'turn' AND status != 'superseded'
           AND COALESCE(turn_usage_attributed, 1) = 1 AND total_tokens >= 0
           AND (total_tokens > 0 OR cumulative_total_tokens < ?)
           AND cumulative_total_tokens >= total_tokens
           AND cumulative_total_tokens <= ?
           AND NOT EXISTS (
             SELECT 1 FROM thread_usage_boundaries f
             WHERE f.provider = l.provider AND f.backend = l.backend
               AND f.thread_id = l.thread_id AND f.turn_id = l.turn_id
           )
         LIMIT 1`,
      ).get(
        line.provider, line.backend, line.threadId, line.turnId,
        line.cumulativeTotalTokens, baseline,
      );
      let inserted = false;
      if (predecessor) {
        const result = db.prepare(
          `INSERT OR IGNORE INTO thread_usage_boundaries
             (provider, backend, thread_id, turn_id, usage_line_id, successor_usage_line_id, cumulative_total_tokens)
           SELECT l.provider, l.backend, l.thread_id, l.turn_id, l.usage_line_id, ?, ?
           FROM thread_usage_lines l
           WHERE l.provider = ? AND l.backend = ? AND l.thread_id = ? AND l.turn_id != ?
             AND l.scope = 'turn' AND l.status != 'superseded'
             AND COALESCE(l.turn_usage_attributed, 1) = 1 AND l.total_tokens >= 0
             AND (l.total_tokens > 0 OR l.cumulative_total_tokens < ?)
             AND l.cumulative_total_tokens >= l.total_tokens
             AND l.cumulative_total_tokens <= ?
             AND NOT EXISTS (
               SELECT 1 FROM thread_usage_boundaries f
               WHERE f.provider = l.provider AND f.backend = l.backend
                 AND f.thread_id = l.thread_id AND f.turn_id = l.turn_id
             )`,
        ).run(
          line.usageLineId, baseline,
          line.provider, line.backend, line.threadId, line.turnId,
          line.cumulativeTotalTokens, baseline,
        );
        inserted = result.changes > 0;
      }
      if (currentLedgerVersion !== undefined && dataVersion !== undefined) {
        const nextMemo = {
          turnId: line.turnId,
          baseline,
          cumulativeTotalTokens: line.cumulativeTotalTokens,
          totalTokensPositive,
          ledgerVersion: ledgerVersions!.get(line.threadId) ?? 0,
          dataVersion,
        };
        if (stagedBoundaryMemos) {
          stagedBoundaryMemos.set(memoKey, nextMemo);
        } else if (!db.inTransaction) {
          this.codexUsageBoundaryMemo.delete(memoKey);
          this.codexUsageBoundaryMemo.set(memoKey, nextMemo);
          while (this.codexUsageBoundaryMemo.size > 512) {
            this.codexUsageBoundaryMemo.delete(this.codexUsageBoundaryMemo.keys().next().value!);
          }
        }
      }
      return inserted;
    }
    return false;
  }

  private readProtectedThreadUsageSync(
    line: ThreadUsageLineRecord,
  ): { line: ThreadUsageLineRecord; summary: ThreadPricingSummary } | undefined {
    if (line.backend !== "codex" || !line.turnId) {
      return undefined;
    }
    const row = this.stateDb.raw.prepare(
      `SELECT l.*, f.cumulative_total_tokens AS usage_ceiling FROM thread_usage_boundaries f
       JOIN thread_usage_lines l ON l.usage_line_id = f.usage_line_id
       WHERE f.provider = ? AND f.backend = ? AND f.thread_id = ? AND f.turn_id = ?`,
    ).get(line.provider, line.backend, line.threadId, line.turnId) as (ThreadUsageLineRow & { usage_ceiling: number }) | undefined;
    if (!row) {
      return undefined;
    }
    // A successor can expose a still-missing final request. Accept that tail
    // only within the durable boundary and with the same per-turn baseline.
    // Once the cumulative endpoint reaches the boundary, usage is finalized.
    if (
      row.cumulative_total_tokens !== row.usage_ceiling
      && line.usageLineId === row.usage_line_id
      && line.cumulativeTotalTokens !== undefined
      && line.cumulativeTotalTokens <= row.usage_ceiling
      && line.cumulativeTotalTokens >= (row.cumulative_total_tokens ?? 0)
      && (
        line.cumulativeTotalTokens - line.totalTokens
          === (row.cumulative_total_tokens ?? 0) - row.total_tokens
        || (
          line.totalTokens > 0
          && line.cumulativeTotalTokens - line.totalTokens
            === (row.cumulative_total_tokens ?? 0)
        )
      )
    ) {
      return undefined;
    }
    const preserved = threadUsageLineFromRow(row);
    this.attachUsageTurnMetadataSync(preserved.backend, preserved.threadId, [preserved]);
    const summaryRow = this.stateDb.raw.prepare(
      `SELECT * FROM thread_pricing_summaries
       WHERE provider = ? AND backend = ? AND thread_id = ? AND currency = ?`,
    ).get(
      preserved.provider, preserved.backend, preserved.parentThreadId ?? preserved.threadId, preserved.currency,
    ) as ThreadPricingSummaryRow | undefined;
    return summaryRow ? { line: preserved, summary: threadPricingSummaryFromRow(summaryRow) } : undefined;
  }

  private readThreadUsageLineSync(
    usageLineId: string,
  ): ThreadUsageLineRecord | undefined {
    const row = this.selectThreadUsageLineSync(usageLineId);
    return row ? threadUsageLineFromRow(row) : undefined;
  }

  private selectThreadUsageLineSync(usageLineId: string): ThreadUsageLineRow | undefined {
    return this.stateDb.raw
      .prepare("SELECT * FROM thread_usage_lines WHERE usage_line_id = ?")
      .get(usageLineId) as ThreadUsageLineRow | undefined;
  }

  private readThreadToolInvocationSync(
    invocationId: string,
  ): ThreadToolInvocationRecord | undefined {
    const row = this.stateDb.raw
      .prepare("SELECT * FROM thread_tool_invocations WHERE invocation_id = ?")
      .get(invocationId) as ThreadToolInvocationRow | undefined;
    return row ? threadToolInvocationFromRow(row) : undefined;
  }

  private readOrInitializeThreadPricingSummarySync(params: {
    backend: string;
    currency: string;
    provider: string;
    threadId: string;
    updatedAt: number;
  }): ThreadPricingSummary {
    const current = this.stateDb.raw.prepare(
      `SELECT * FROM thread_pricing_summaries
       WHERE provider = @provider AND backend = @backend AND thread_id = @threadId
         AND currency = @currency AND ledger_delta_ready = 1`,
    ).get(params) as ThreadPricingSummaryRow | undefined;
    // Older buckets can be stale and new buckets can already have child
    // usage. Establish an exact baseline with the existing scoped query.
    return current
      ? threadPricingSummaryFromRow(current)
      : this.recomputeThreadPricingSummarySync(params);
  }

  private recomputeThreadPricingSummarySync(params: {
    backend: string;
    currency: string;
    provider: string;
    threadId: string;
    updatedAt: number;
  }): ThreadPricingSummary {
    const row = this.stateDb.raw
      .prepare(
        `SELECT
           COUNT(*) AS usage_line_count,
           SUM(CASE WHEN price_status = 'priced' THEN 1 ELSE 0 END) AS priced_usage_line_count,
           SUM(CASE WHEN price_status != 'priced' THEN 1 ELSE 0 END) AS unpriced_usage_line_count,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
           COALESCE(SUM(uncached_input_tokens), 0) AS uncached_input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(reasoning_output_tokens), 0) AS reasoning_output_tokens,
           COALESCE(SUM(total_tokens), 0) AS total_tokens,
           COALESCE(SUM(CASE WHEN price_status = 'priced' THEN total_cost_micros ELSE 0 END), 0)
             AS total_cost_micros
         FROM (
           SELECT *
           FROM thread_usage_lines
           WHERE provider = ?
             AND backend = ?
             AND currency = ?
             AND status != 'superseded'
             AND thread_id = ?
           UNION ALL
           SELECT *
           FROM thread_usage_lines
           WHERE provider = ?
             AND backend = ?
             AND currency = ?
             AND status != 'superseded'
             AND parent_thread_id = ?
             AND thread_id != ?
         )`,
      )
      .get(
        params.provider,
        params.backend,
        params.currency,
        params.threadId,
        params.provider,
        params.backend,
        params.currency,
        params.threadId,
        params.threadId,
      ) as ThreadPricingAggregateRow;

    const summary: ThreadPricingSummary = {
      backend: params.backend,
      cachedInputTokens: row.cached_input_tokens ?? 0,
      currency: params.currency,
      inputTokens: row.input_tokens ?? 0,
      outputTokens: row.output_tokens ?? 0,
      pricedUsageLineCount: row.priced_usage_line_count ?? 0,
      provider: params.provider,
      reasoningOutputTokens: row.reasoning_output_tokens ?? 0,
      threadId: params.threadId,
      totalCostMicros: row.total_cost_micros ?? 0,
      totalTokens: row.total_tokens ?? 0,
      uncachedInputTokens: row.uncached_input_tokens ?? 0,
      unpricedUsageLineCount: row.unpriced_usage_line_count ?? 0,
      updatedAt: params.updatedAt,
      usageLineCount: row.usage_line_count ?? 0,
    };

    if (summary.usageLineCount === 0) {
      this.stateDb.raw
        .prepare(
          `DELETE FROM thread_pricing_summaries
           WHERE provider = ? AND backend = ? AND thread_id = ? AND currency = ?`,
        )
        .run(params.provider, params.backend, params.threadId, params.currency);
      return summary;
    }

    this.stateDb.raw
      .prepare(
        `INSERT INTO thread_pricing_summaries (
          provider,
          backend,
          thread_id,
          currency,
          usage_line_count,
          priced_usage_line_count,
          unpriced_usage_line_count,
          input_tokens,
          cached_input_tokens,
          uncached_input_tokens,
          output_tokens,
          reasoning_output_tokens,
          total_tokens,
          total_cost_micros,
          updated_at,
          ledger_delta_ready
        ) VALUES (
          @provider,
          @backend,
          @threadId,
          @currency,
          @usageLineCount,
          @pricedUsageLineCount,
          @unpricedUsageLineCount,
          @inputTokens,
          @cachedInputTokens,
          @uncachedInputTokens,
          @outputTokens,
          @reasoningOutputTokens,
          @totalTokens,
          @totalCostMicros,
          @updatedAt,
          1
        )
        ON CONFLICT(provider, backend, thread_id, currency) DO UPDATE SET
          usage_line_count = excluded.usage_line_count,
          priced_usage_line_count = excluded.priced_usage_line_count,
          unpriced_usage_line_count = excluded.unpriced_usage_line_count,
          input_tokens = excluded.input_tokens,
          cached_input_tokens = excluded.cached_input_tokens,
          uncached_input_tokens = excluded.uncached_input_tokens,
          output_tokens = excluded.output_tokens,
          reasoning_output_tokens = excluded.reasoning_output_tokens,
          total_tokens = excluded.total_tokens,
          total_cost_micros = excluded.total_cost_micros,
          updated_at = excluded.updated_at,
          ledger_delta_ready = 1`,
      )
      .run(summary);

    return summary;
  }
}

/** Check whether a linked directory was created by the handoff service. */
function isHandoffDirectory(directory: LinkedDirectorySummary): boolean {
  return (
    directory.id.startsWith("pwragent-handoff:") ||
    directory.id.startsWith("pwragnt-handoff:")  // legacy prefix from pre-rebrand data
  );
}

function linkedDirectoriesEquivalent(
  left: LinkedDirectorySummary,
  right: LinkedDirectorySummary,
): boolean {
  if (left.id === right.id) {
    return true;
  }
  if (left.kind !== right.kind) {
    return false;
  }
  if (normalizeLinkedDirectoryPath(left.path) !== normalizeLinkedDirectoryPath(right.path)) {
    return false;
  }
  return (
    normalizeLinkedDirectoryPath(left.worktreePath) ===
    normalizeLinkedDirectoryPath(right.worktreePath)
  );
}

function sameWorktreeCheckout(
  left: LinkedDirectorySummary,
  right: LinkedDirectorySummary,
): boolean {
  return normalizeLinkedDirectoryPath(left.worktreePath ?? left.path)
    === normalizeLinkedDirectoryPath(right.worktreePath ?? right.path);
}

function normalizeLinkedDirectoryPath(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized ? path.resolve(normalized) : undefined;
}

function normalizeThreadAgent(
  input: NavigationLaunchpadAgent,
  now = Date.now(),
): NonNullable<ThreadOverlayState["agent"]> {
  const name = input.name.trim();
  if (!name) {
    throw new Error("Agent thread name is required.");
  }
  const instructions = input.instructions?.trim();
  const instructionLineCount = instructions ? instructions.split(/\r?\n/).length : 0;
  return {
    name,
    instructions: instructions || undefined,
    ...(input.instructionsDelivery === "workspace-file"
      ? { instructionsDelivery: "workspace-file" as const }
      : {}),
    instructionLineCount,
    instructionsTooLong:
      instructionLineCount > AGENT_PERSONA_INSTRUCTIONS_LINE_GUIDANCE,
    updatedAt: now,
  };
}

/** What `readThreadUsageSettings` reads; absent fields are undefined. */
export type ThreadUsageSettings = Pick<
  ThreadOverlayState,
  "model" | "reasoningEffort" | "serviceTier" | "fastMode" | "forkSourceThreadId" | "forkBaselineCaptured"
>;

/**
 * How long a stored stamp (`lastSeenAt`, `prsFetchedAt`) may lag a re-assertion
 * of an unchanged value before it is rewritten. Each rewrite copies the whole
 * overlay row, and neither stamp is read at a finer grain than minutes.
 */
const UNCHANGED_STAMP_REFRESH_MS = 5 * 60_000;

function isStampFresh(stored: number | undefined, next: number): boolean {
  return stored !== undefined && next - stored < UNCHANGED_STAMP_REFRESH_MS;
}

type OwnerThreadOverlay = ThreadOverlayState & {
  messagingFileTools?: boolean;
  nativeMembershipRetired?: boolean;
  archived?: boolean;
  createdAt?: number;
  updatedAt?: number;
  cwd?: string;
};

const OWNER_OVERLAY_FIELDS = [
  ["archived", "archived"],
  ["executionMode", "executionMode"], ["model", "model"], ["reasoningEffort", "reasoningEffort"],
  ["serviceTier", "serviceTier"], ["fastMode", "fastMode"],
  ["executionModeUpdatedAt", "executionModeUpdatedAt"], ["reasoningEffortsByModel", "reasoningEffortsByModel"],
  ["modelMigrationRevision", "modelMigrationRevision"], ["modelSettingsManuallyUpdatedAt", "modelSettingsManuallyUpdatedAt"],
  ["createdAt", "createdAt"], ["updatedAt", "updatedAt"], ["cwd", "cwd"],
  ["pinnedRank", "pinnedRank"], ["settledAt", "settledAt"], ["snoozedUntil", "snoozedUntil"], ["snoozedAt", "snoozedAt"], ["seenAt", "lastSeenAt"], ["seenUpdatedAt", "lastSeenUpdatedAt"],
  ["archivedAt", "archiveTombstonedAt"], ["restoredAt", "archiveRestoredAt"],
  ["archiveRetentionStartedAt", "archiveRetentionStartedAt"],
  ["subthreadOrder", "subthreadOrder"], ["subthreadsCollapsed", "subthreadsCollapsed"],
  ["stackLead", "stackLead"],
  ["messagingFileTools", "messagingFileTools"],
  ["nativeMembershipRetired", "nativeMembershipRetired"],
] as const;

function ownerThreadRecord(state: OwnerThreadOverlay): OwnerThreadRecord {
  const patch: OwnerThreadMetadataPatch = {
    title: state.title === undefined ? undefined : { text: state.title, source: state.titleSource ?? "fallback",
      ...(state.titleNativeName !== undefined ? { nativeName: state.titleNativeName } : {}) },
    parent: state.parentThreadId !== undefined ? {
      backend: state.parentThreadBackend ?? state.backend,
      threadId: state.parentThreadId,
      ...(state.parentThreadInstanceId !== undefined ? { instanceId: state.parentThreadInstanceId } : {}),
    } : undefined,
  };
  for (const [field, stored] of OWNER_OVERLAY_FIELDS) Object.assign(patch, { [field]: state[stored] });
  return patchOwnerThreadMetadata(undefined, { backend: state.backend, threadId: state.threadId }, patch);
}

/** Structural equality for JSON-shaped overlay values; `undefined` equals `undefined` only. */
function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  const serialize = (value: unknown) => JSON.stringify(value, (_key, item: unknown) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, Reflect.get(item, key)]));
  });
  return serialize(left) === serialize(right);
}

/** Arrays that moved out of `threads.payload` into their own tables. */
type LegacyOverlayArrays = {
  subAgents?: unknown;
  immutableUsageActivities?: unknown;
};

function normalizeThreadOverlayState(
  state: ThreadOverlayState,
): ThreadOverlayState {
  // A row a one-time move has not reached may still carry its card or usage
  // array. Both are read from their own tables; never hand an array onward.
  const legacy = state as ThreadOverlayState & LegacyOverlayArrays;
  if (legacy.subAgents !== undefined || legacy.immutableUsageActivities !== undefined) {
    const { subAgents: _legacyCards, immutableUsageActivities: _legacyUsage, ...withoutArrays } = legacy;
    state = withoutArrays;
  }
  if (
    state.agent?.instructions === LEGACY_HANDOFF_AGENT_INSTRUCTIONS &&
    state.handoffOrigin &&
    (
      !state.handoffOrigin.taskTitle ||
      state.agent.name === state.handoffOrigin.taskTitle
    )
  ) {
    const { agent: _legacyHandoffAgent, ...withoutAgent } = state;
    return withoutAgent;
  }
  return state;
}

type ThreadUsageLineRow = {
  usage_line_id: string;
  usage_turn_id: string | null;
  provider: string;
  account_key: string | null;
  backend: string;
  thread_id: string;
  parent_thread_id: string | null;
  turn_id: string | null;
  source: ThreadUsageLineRecord["source"];
  source_item_id: string | null;
  scope: ThreadUsageLineRecord["scope"];
  status: ThreadUsageLineRecord["status"];
  created_at: number;
  completed_at: number | null;
  model: string | null;
  reasoning_effort: string | null;
  service_tier: string | null;
  fast_mode: number | null;
  turn_usage_attributed: number | null;
  settings_source: ThreadUsageLineRecord["settingsSource"] | null;
  settings_confidence: ThreadUsageLineRecord["settingsConfidence"] | null;
  input_tokens: number;
  cache_write_input_tokens: number;
  cache_reads_reported: number | null;
  cached_input_tokens: number;
  uncached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  total_tokens: number;
  cumulative_input_tokens: number | null;
  cumulative_cache_write_input_tokens: number | null;
  cumulative_cached_input_tokens: number | null;
  cumulative_uncached_input_tokens: number | null;
  cumulative_output_tokens: number | null;
  cumulative_reasoning_output_tokens: number | null;
  cumulative_total_tokens: number | null;
  price_status: ThreadUsageLineRecord["priceStatus"];
  price_unavailable_reason: ThreadUsageLineRecord["priceUnavailableReason"] | null;
  currency: string;
  pricing_catalog_id: string | null;
  pricing_catalog_version: string | null;
  pricing_basis: ThreadUsageLineRecord["pricingBasis"] | null;
  request_pricing: string | null;
  pricing_rate_id: string | null;
  uncached_input_cost_micros: number;
  cache_write_input_cost_micros: number;
  cached_input_cost_micros: number;
  output_cost_micros: number;
  total_cost_micros: number;
  cumulative_total_cost_micros: number | null;
  observed_cold_replay_count: number | null;
  observed_cold_replay_uncached_tokens: number | null;
  observed_hot_replay_cached_tokens: number | null;
  observed_hot_replay_count: number | null;
  updated_at: number;
};

type ThreadPricingSummaryRow = {
  provider: string;
  backend: string;
  thread_id: string;
  currency: string;
  usage_line_count: number;
  priced_usage_line_count: number;
  unpriced_usage_line_count: number;
  input_tokens: number;
  cached_input_tokens: number;
  uncached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  total_tokens: number;
  total_cost_micros: number;
  updated_at: number;
};

type ThreadPricingAggregateRow = Omit<
  ThreadPricingSummaryRow,
  "backend" | "thread_id" | "currency" | "updated_at"
>;

type ThreadToolInvocationRow = {
  invocation_id: string;
  finding_id: string | null;
  backend: ThreadToolInvocationRecord["backend"];
  thread_id: string;
  turn_id: string | null;
  item_id: string;
  tool_name: string;
  normalized_command: string | null;
  category: ThreadToolInvocationRecord["category"];
  status: ThreadToolInvocationStatus;
  started_at: number | null;
  completed_at: number | null;
  observed_at: number;
  updated_at: number;
  session_id: string | null;
  process_id: string | null;
  exit_code: number | null;
  output_chars: number;
  output_lines: number;
  estimated_output_tokens: number;
  warning_lines: number;
  error_lines: number;
  info_lines: number;
  debug_lines: number;
  output_truncated: number;
  output_state: ThreadToolInvocationRecord["outputState"] | null;
  source: NonNullable<ThreadToolInvocationRecord["source"]>;
  noisy: number;
  noisy_reason: string | null;
  suggested_prompt: string | null;
};

type ThreadToolInvocationSummaryRow = {
  category: ThreadToolInvocationSummary["category"];
  tool_name: string;
  invocation_count: number;
  output_chars: number;
  output_lines: number;
  estimated_output_tokens: number;
  warning_lines: number;
  error_lines: number;
  info_lines: number;
  debug_lines: number;
  noisy_invocation_count: number;
  last_observed_at: number;
};

type ThreadToolInvocationAlertRow = {
  alert_id: string;
  backend: ThreadToolInvocationAlert["backend"];
  thread_id: string;
  turn_id: string | null;
  kind: ThreadToolInvocationAlert["kind"];
  severity: ThreadToolInvocationAlert["severity"];
  tool_name: string;
  session_id: string | null;
  process_id: string | null;
  first_observed_at: number;
  last_observed_at: number;
  invocation_count: number;
  invocation_ids: string | null;
  total_output_chars: number;
  estimated_output_tokens: number;
  worst_invocation_id: string | null;
  worst_output_chars: number | null;
  average_interval_ms: number | null;
  message: string;
  suggested_prompt: string;
  created_at: number;
  updated_at: number;
};

type ThreadToolAnalysisRow = {
  analyzer_version: string;
  analyzed_at: number;
  completeness: ThreadToolAnalysisCoverage["completeness"];
  entry_count: number;
  invocation_count: number;
  missing_output_count: number;
  page_count: number;
  scanned_through: string | null;
  explanation: string | null;
};

function normalizeThreadToolInvocation(
  invocation: ThreadToolInvocationRecord,
): ThreadToolInvocationRecord {
  const outputChars = clampTokenCount(invocation.outputChars);
  const estimatedOutputTokens =
    invocation.estimatedOutputTokens > 0
      ? clampTokenCount(invocation.estimatedOutputTokens)
      : Math.ceil(outputChars / 4);
  return {
    ...invocation,
    estimatedOutputTokens,
    itemId: invocation.itemId.trim() || invocation.invocationId,
    outputChars,
    outputLines: clampTokenCount(invocation.outputLines),
    warningLines: clampTokenCount(invocation.warningLines),
    errorLines: clampTokenCount(invocation.errorLines),
    infoLines: clampTokenCount(invocation.infoLines),
    debugLines: clampTokenCount(invocation.debugLines),
    toolName: invocation.toolName.trim() || "unknown",
  };
}

function mergeThreadToolInvocationForUpsert(
  incoming: ThreadToolInvocationRecord,
  existing: ThreadToolInvocationRecord,
): ThreadToolInvocationRecord {
  const shouldAccumulateOutput =
    existing.status === "in_progress" &&
    incoming.status === "in_progress" &&
    incoming.outputChars > 0;
  const outputChars = shouldAccumulateOutput
    ? existing.outputChars + incoming.outputChars
    : Math.max(existing.outputChars, incoming.outputChars);
  return {
    ...incoming,
    ...(incoming.completedAt !== undefined
      ? { completedAt: incoming.completedAt }
      : existing.completedAt !== undefined
        ? { completedAt: existing.completedAt }
        : {}),
    ...(incoming.exitCode !== undefined
      ? { exitCode: incoming.exitCode }
      : existing.exitCode !== undefined
        ? { exitCode: existing.exitCode }
        : {}),
    ...(incoming.normalizedCommand
      ? { normalizedCommand: incoming.normalizedCommand }
      : existing.normalizedCommand
        ? { normalizedCommand: existing.normalizedCommand }
        : {}),
    ...(incoming.processId
      ? { processId: incoming.processId }
      : existing.processId
        ? { processId: existing.processId }
        : {}),
    ...(incoming.sessionId
      ? { sessionId: incoming.sessionId }
      : existing.sessionId
        ? { sessionId: existing.sessionId }
        : {}),
    ...(incoming.startedAt !== undefined || existing.startedAt !== undefined
      ? {
          startedAt: Math.min(
            incoming.startedAt ?? incoming.observedAt,
            existing.startedAt ?? existing.observedAt,
          ),
        }
      : {}),
    debugLines: shouldAccumulateOutput
      ? existing.debugLines + incoming.debugLines
      : Math.max(existing.debugLines, incoming.debugLines),
    estimatedOutputTokens: Math.ceil(outputChars / 4),
    errorLines: shouldAccumulateOutput
      ? existing.errorLines + incoming.errorLines
      : Math.max(existing.errorLines, incoming.errorLines),
    infoLines: shouldAccumulateOutput
      ? existing.infoLines + incoming.infoLines
      : Math.max(existing.infoLines, incoming.infoLines),
    noisy: existing.noisy || incoming.noisy,
    ...(incoming.noisyReason
      ? { noisyReason: incoming.noisyReason }
      : existing.noisyReason
        ? { noisyReason: existing.noisyReason }
        : {}),
    observedAt: Math.max(existing.observedAt, incoming.observedAt),
    outputChars,
    outputLines: shouldAccumulateOutput
      ? existing.outputLines + incoming.outputLines
      : Math.max(existing.outputLines, incoming.outputLines),
    outputTruncated: existing.outputTruncated || incoming.outputTruncated,
    status: terminalToolInvocationStatus(existing.status)
      ? existing.status
      : incoming.status,
    updatedAt: Math.max(existing.updatedAt, incoming.updatedAt),
    warningLines: shouldAccumulateOutput
      ? existing.warningLines + incoming.warningLines
      : Math.max(existing.warningLines, incoming.warningLines),
  };
}

function terminalToolInvocationStatus(status: ThreadToolInvocationStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function normalizeThreadToolInvocationAlert(
  alert: ThreadToolInvocationAlert,
): ThreadToolInvocationAlert {
  const totalOutputChars = clampTokenCount(alert.totalOutputChars);
  return {
    ...alert,
    estimatedOutputTokens:
      alert.estimatedOutputTokens > 0
        ? clampTokenCount(alert.estimatedOutputTokens)
        : Math.ceil(totalOutputChars / 4),
    invocationCount: clampTokenCount(alert.invocationCount),
    totalOutputChars,
  };
}

function normalizeThreadUsageLine(
  line: ThreadUsageLineRecord,
  updatedAt: number,
): ThreadUsageLineRecord {
  const inputTokens = clampTokenCount(line.inputTokens);
  const cachedInputTokens = Math.min(inputTokens, clampTokenCount(line.cachedInputTokens));
  const cacheWriteInputTokens = Math.min(
    Math.max(0, inputTokens - cachedInputTokens),
    clampTokenCount(line.cacheWriteInputTokens),
  );
  const uncachedInputTokens = Math.max(
    0,
    line.uncachedInputTokens ?? inputTokens - cachedInputTokens,
  );
  const outputTokens = clampTokenCount(line.outputTokens);
  const reasoningOutputTokens = clampTokenCount(line.reasoningOutputTokens);
  const totalTokens =
    line.totalTokens > 0
      ? clampTokenCount(line.totalTokens)
      : inputTokens + outputTokens + reasoningOutputTokens;
  return {
    ...line,
    cacheWriteInputTokens,
    cachedInputTokens,
    completedAt: line.completedAt,
    createdAt: line.createdAt || updatedAt,
    currency: line.currency || "USD",
    ...(line.cumulativeCachedInputTokens !== undefined
      ? { cumulativeCachedInputTokens: clampTokenCount(line.cumulativeCachedInputTokens) }
      : {}),
    ...(line.cumulativeCacheWriteInputTokens !== undefined
      ? {
          cumulativeCacheWriteInputTokens: clampTokenCount(
            line.cumulativeCacheWriteInputTokens,
          ),
        }
      : {}),
    ...(line.cumulativeInputTokens !== undefined
      ? { cumulativeInputTokens: clampTokenCount(line.cumulativeInputTokens) }
      : {}),
    ...(line.cumulativeOutputTokens !== undefined
      ? { cumulativeOutputTokens: clampTokenCount(line.cumulativeOutputTokens) }
      : {}),
    ...(line.cumulativeReasoningOutputTokens !== undefined
      ? {
          cumulativeReasoningOutputTokens: clampTokenCount(
            line.cumulativeReasoningOutputTokens,
          ),
        }
      : {}),
    ...(line.cumulativeTotalCostMicros !== undefined
      ? {
          cumulativeTotalCostMicros: clampTokenCount(
            line.cumulativeTotalCostMicros,
          ),
        }
      : {}),
    ...(line.cumulativeTotalTokens !== undefined
      ? { cumulativeTotalTokens: clampTokenCount(line.cumulativeTotalTokens) }
      : {}),
    ...(line.cumulativeUncachedInputTokens !== undefined
      ? {
          cumulativeUncachedInputTokens: clampTokenCount(
            line.cumulativeUncachedInputTokens,
          ),
        }
      : {}),
    inputTokens,
    outputTokens,
    reasoningOutputTokens,
    ...(line.startedAt !== undefined ? { startedAt: line.startedAt } : {}),
    totalTokens,
    uncachedInputTokens,
    provider: line.provider || "openai",
    ...(line.usageTurnId
      ? { usageTurnId: line.usageTurnId }
      : line.source === "openai_decisions"
          && line.scope === "monitor"
          && !line.turnId
          && line.startedAt === undefined
          && line.observedColdReplayCount === undefined
          && line.observedColdReplayUncachedTokens === undefined
          && line.observedHotReplayCachedTokens === undefined
          && line.observedHotReplayCount === undefined
          && line.finalContextTokens === undefined
          && line.peakContextTokens === undefined
          && line.modelContextWindow === undefined
        ? {}
        : {
            usageTurnId: [
              line.provider || "openai",
              line.backend,
              line.threadId,
              line.turnId ?? line.usageLineId,
            ].join(":"),
          }),
  };
}

function mergeThreadUsageLineForUpsert(
  line: ThreadUsageLineRecord,
  existing: ThreadUsageLineRecord,
): ThreadUsageLineRecord {
  let effectiveLine = line;
  if (
    line.scope === "turn"
    && existing.scope === "turn"
    && existing.turnUsageAttributed !== false
    && line.cumulativeTotalTokens !== undefined
    && existing.cumulativeTotalTokens !== undefined
  ) {
    const deltaCumTotal = line.cumulativeTotalTokens - existing.cumulativeTotalTokens;
    const deltaCumInput = (line.cumulativeInputTokens ?? 0) - (existing.cumulativeInputTokens ?? 0);
    const deltaCumCached =
      (line.cumulativeCachedInputTokens ?? 0) - (existing.cumulativeCachedInputTokens ?? 0);
    const deltaCumOutput =
      (line.cumulativeOutputTokens ?? 0) - (existing.cumulativeOutputTokens ?? 0);
    const deltaCumReasoning =
      (line.cumulativeReasoningOutputTokens ?? 0) - (existing.cumulativeReasoningOutputTokens ?? 0);
    if (deltaCumTotal <= 0 && line.totalTokens < existing.totalTokens) {
      // Out-of-order stale snapshot (or post-reset redelivery at the same
      // cumulative watermark): keep the monotonic durable token, cumulative,
      // cost, and pricing-provenance fields while allowing status or metadata
      // updates (such as completedAt) to land.
      effectiveLine = {
        ...line,
        cacheWriteInputCostMicros: existing.cacheWriteInputCostMicros,
        cacheWriteInputTokens: existing.cacheWriteInputTokens,
        cachedInputCostMicros: existing.cachedInputCostMicros,
        cachedInputTokens: existing.cachedInputTokens,
        cumulativeCachedInputTokens: existing.cumulativeCachedInputTokens,
        cumulativeCacheWriteInputTokens: existing.cumulativeCacheWriteInputTokens,
        cumulativeInputTokens: existing.cumulativeInputTokens,
        cumulativeOutputTokens: existing.cumulativeOutputTokens,
        cumulativeReasoningOutputTokens: existing.cumulativeReasoningOutputTokens,
        cumulativeTotalTokens: existing.cumulativeTotalTokens,
        cumulativeUncachedInputTokens: existing.cumulativeUncachedInputTokens,
        currency: existing.currency,
        inputTokens: existing.inputTokens,
        outputCostMicros: existing.outputCostMicros,
        outputTokens: existing.outputTokens,
        priceStatus: existing.priceStatus,
        priceUnavailableReason: existing.priceUnavailableReason,
        pricingBasis: existing.pricingBasis,
        pricingCatalogId: existing.pricingCatalogId,
        pricingCatalogVersion: existing.pricingCatalogVersion,
        pricingRateId: existing.pricingRateId,
        provider: existing.provider,
        reasoningOutputTokens: existing.reasoningOutputTokens,
        requestPricing: existing.requestPricing,
        totalCostMicros: existing.totalCostMicros,
        totalTokens: existing.totalTokens,
        uncachedInputCostMicros: existing.uncachedInputCostMicros,
        uncachedInputTokens: existing.uncachedInputTokens,
      };
    } else if (
      deltaCumTotal >= 0
      && deltaCumInput >= 0
      && deltaCumCached >= 0
      && deltaCumOutput >= 0
      && deltaCumReasoning >= 0
    ) {
      const existingBaselineTotal = existing.cumulativeTotalTokens - existing.totalTokens;
      const lineBaselineTotal = line.cumulativeTotalTokens - line.totalTokens;
      // After a restart or cold in-memory baseline, a multi-request turn can
      // re-seed its baseline from only the latest request (lineBaselineTotal >
      // existingBaselineTotal). Preserve the durable baseline by adding only
      // the verified cumulative advance onto the persisted turn totals.
      if (
        existingBaselineTotal >= 0
        && lineBaselineTotal >= 0
        && lineBaselineTotal > existingBaselineTotal
      ) {
        const inputTokens = existing.inputTokens + deltaCumInput;
        const cachedInputTokens = Math.min(
          inputTokens,
          existing.cachedInputTokens + deltaCumCached,
        );
        const cacheWriteInputTokens = Math.max(
          existing.cacheWriteInputTokens ?? 0,
          line.cacheWriteInputTokens ?? 0,
        );
        const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens);
        const outputTokens = existing.outputTokens + deltaCumOutput;
        const reasoningOutputTokens = existing.reasoningOutputTokens + deltaCumReasoning;
        const totalTokens = existing.totalTokens + deltaCumTotal;
        const provider = existing.provider || line.provider;
        const nativeProvider =
          provider === "openai"
          || provider === "qwen"
          || provider === "xai"
          || provider === "anthropic"
          || provider === "google";
        const preserveCustomProviderPricing =
          existing.pricingBasis === "configured-provider"
          || line.pricingBasis === "configured-provider"
          || (!nativeProvider && existing.priceStatus === "priced");
        if (preserveCustomProviderPricing) {
          const deltaUncachedInput = Math.max(0, uncachedInputTokens - existing.uncachedInputTokens);
          const deltaCachedInput = Math.max(0, cachedInputTokens - existing.cachedInputTokens);
          const deltaCacheWrite = Math.max(
            0,
            cacheWriteInputTokens - (existing.cacheWriteInputTokens ?? 0),
          );
          const scaleComponentCost = (
            deltaCount: number,
            lineCount: number,
            lineCost: number,
            existingCount: number,
            existingCost: number,
          ): number => {
            if (deltaCount <= 0) return 0;
            if (lineCount > 0 && lineCost > 0) {
              return deltaCount === lineCount
                ? lineCost
                : Math.round((lineCost * deltaCount) / lineCount);
            }
            if (existingCount > 0 && existingCost > 0) {
              return Math.round((existingCost * deltaCount) / existingCount);
            }
            return 0;
          };
          const uncachedInputCostMicros =
            existing.uncachedInputCostMicros
            + scaleComponentCost(
              deltaUncachedInput,
              line.uncachedInputTokens,
              line.uncachedInputCostMicros,
              existing.uncachedInputTokens,
              existing.uncachedInputCostMicros,
            );
          const cachedInputCostMicros =
            existing.cachedInputCostMicros
            + scaleComponentCost(
              deltaCachedInput,
              line.cachedInputTokens,
              line.cachedInputCostMicros,
              existing.cachedInputTokens,
              existing.cachedInputCostMicros,
            );
          const cacheWriteInputCostMicros =
            (existing.cacheWriteInputCostMicros ?? 0)
            + scaleComponentCost(
              deltaCacheWrite,
              line.cacheWriteInputTokens ?? 0,
              line.cacheWriteInputCostMicros ?? 0,
              existing.cacheWriteInputTokens ?? 0,
              existing.cacheWriteInputCostMicros ?? 0,
            );
          const outputCostMicros =
            existing.outputCostMicros
            + scaleComponentCost(
              deltaCumOutput,
              line.outputTokens,
              line.outputCostMicros,
              existing.outputTokens,
              existing.outputCostMicros,
            );
          const totalCostMicros =
            uncachedInputCostMicros
            + cachedInputCostMicros
            + cacheWriteInputCostMicros
            + outputCostMicros;
          effectiveLine = {
            ...line,
            cacheWriteInputCostMicros,
            cacheWriteInputTokens,
            cachedInputCostMicros,
            cachedInputTokens,
            currency: existing.currency || line.currency,
            inputTokens,
            outputCostMicros,
            outputTokens,
            priceStatus:
              existing.priceStatus === "priced" || line.priceStatus === "priced"
                ? "priced"
                : line.priceStatus,
            pricingBasis: existing.pricingBasis ?? line.pricingBasis,
            pricingCatalogId: existing.pricingCatalogId ?? line.pricingCatalogId,
            pricingCatalogVersion: existing.pricingCatalogVersion ?? line.pricingCatalogVersion,
            pricingRateId: existing.pricingRateId ?? line.pricingRateId,
            provider,
            reasoningOutputTokens,
            requestPricing: undefined,
            totalCostMicros,
            totalTokens,
            uncachedInputCostMicros,
            uncachedInputTokens,
          };
        } else {
          effectiveLine = {
            ...line,
            cachedInputTokens,
            cacheWriteInputTokens,
            inputTokens,
            outputTokens,
            pricingBasis: undefined,
            reasoningOutputTokens,
            requestPricing: undefined,
            totalTokens,
            uncachedInputTokens,
          };
        }
      }
    }
  }

  const merged: ThreadUsageLineRecord = {
    ...effectiveLine,
    ...(existing.accountKey || effectiveLine.accountKey
      ? { accountKey: existing.accountKey ?? effectiveLine.accountKey }
      : {}),
    createdAt: Math.min(existing.createdAt, effectiveLine.createdAt),
    ...(effectiveLine.fastMode !== undefined
      ? { fastMode: effectiveLine.fastMode }
      : existing.fastMode !== undefined
        ? { fastMode: existing.fastMode }
        : {}),
    ...(existing.model
      ? { model: existing.model }
      : effectiveLine.model
        ? { model: effectiveLine.model }
        : {}),
    ...(effectiveLine.reasoningEffort
      ? { reasoningEffort: effectiveLine.reasoningEffort }
      : existing.reasoningEffort
        ? { reasoningEffort: existing.reasoningEffort }
        : {}),
    ...(effectiveLine.serviceTier
      ? { serviceTier: effectiveLine.serviceTier }
      : existing.serviceTier
        ? { serviceTier: existing.serviceTier }
        : {}),
    ...(effectiveLine.startedAt !== undefined || existing.startedAt !== undefined
      ? {
          startedAt: Math.min(
            existing.startedAt ?? effectiveLine.startedAt ?? effectiveLine.createdAt,
            effectiveLine.startedAt ?? existing.startedAt ?? existing.createdAt,
          ),
        }
      : {}),
    settingsConfidence: mergeUsageSettingValue(
      effectiveLine.settingsConfidence,
      existing.settingsConfidence,
    ),
    settingsSource: mergeUsageSettingValue(
      effectiveLine.settingsSource,
      existing.settingsSource,
    ),
  };

  // A refresh can retain all measured tokens but lack the request breakdown
  // used to price them (for example after a restart). Do not erase that exact
  // price with an aggregate estimate. Changed usage or settings must still
  // be priced afresh; retaining the old cost there would hide additional work.
  if (
    merged.pricingBasis !== "request-components"
    && merged.scope !== "latest-request"
    && existing.priceStatus === "priced"
    && existing.pricingBasis === "request-components"
    && merged.provider === existing.provider
    && merged.currency === existing.currency
    && merged.model === existing.model
    && merged.serviceTier === existing.serviceTier
    && merged.fastMode === existing.fastMode
    && merged.inputTokens === existing.inputTokens
    && merged.uncachedInputTokens === existing.uncachedInputTokens
    && merged.cachedInputTokens === existing.cachedInputTokens
    && (merged.cacheWriteInputTokens ?? 0) === (existing.cacheWriteInputTokens ?? 0)
    && merged.outputTokens === existing.outputTokens
    && merged.reasoningOutputTokens === existing.reasoningOutputTokens
  ) {
    return {
      ...merged,
      cacheWriteInputCostMicros: existing.cacheWriteInputCostMicros,
      cachedInputCostMicros: existing.cachedInputCostMicros,
      outputCostMicros: existing.outputCostMicros,
      priceStatus: existing.priceStatus,
      priceUnavailableReason: undefined,
      pricingBasis: existing.pricingBasis,
      pricingCatalogId: existing.pricingCatalogId,
      pricingCatalogVersion: existing.pricingCatalogVersion,
      pricingRateId: existing.pricingRateId,
      requestPricing: existing.requestPricing,
      totalCostMicros: existing.totalCostMicros,
      uncachedInputCostMicros: existing.uncachedInputCostMicros,
    };
  }
  return repriceTokenUsageLine(merged);
}

function mergeUsageSettingValue<T extends string>(
  next: T | undefined,
  existing: T | undefined,
): T | undefined {
  if (!next || next === "unknown") {
    return existing;
  }
  return next;
}

function enrichProtectedThreadUsage(
  preserved: ThreadUsageLineRecord,
  incoming: ThreadUsageLineRecord,
): ThreadUsageLineRecord | undefined {
  let enriched = { ...preserved };
  let changed = false;
  for (const key of [
    "model", "reasoningEffort", "serviceTier", "fastMode", "completedAt",
    "finalContextTokens", "peakContextTokens", "modelContextWindow",
  ] as const) {
    if (preserved[key] === undefined && incoming[key] !== undefined) {
      enriched = { ...enriched, [key]: incoming[key] };
      changed = true;
    }
  }
  // Live usage can precede hydration of the actual start time; the turn table
  // initially uses the observation time. Replace that fallback once, without
  // overwriting an already-enriched start time on subsequent replays.
  if (incoming.startedAt !== undefined
    && (preserved.startedAt === undefined
      || (preserved.startedAt === preserved.createdAt && incoming.startedAt < preserved.startedAt))) {
    enriched.startedAt = incoming.startedAt;
    changed = true;
  }
  if (!changed) {
    return undefined;
  }
  // Never copy the incoming cost or reprice a finalized priced row. A missing
  // model/context ceiling can price an unpriced row using its frozen tokens.
  return preserved.priceStatus === "priced" ? enriched : repriceTokenUsageLine(enriched);
}

type UsageTurnMetadataRow = {
  completed_at: number | null;
  started_at: number | null;
  usage_turn_id: string;
  observed_cold_replay_count: number | null;
  observed_cold_replay_uncached_tokens: number | null;
  observed_hot_replay_cached_tokens: number | null;
  observed_hot_replay_count: number | null;
  final_context_tokens: number | null;
  peak_context_tokens: number | null;
  model_context_window: number | null;
};

function applyUsageTurnMetadata(
  lines: ThreadUsageLineRecord[],
  turnRows: readonly UsageTurnMetadataRow[],
): void {
  if (turnRows.length === 0) {
    return;
  }
  const byTurnId = new Map(turnRows.map((row) => [row.usage_turn_id, row]));
  for (const line of lines) {
    if (!line.usageTurnId) {
      continue;
    }
    const turn = byTurnId.get(line.usageTurnId);
    if (!turn) {
      continue;
    }
    if (turn.started_at !== null) {
      line.startedAt = turn.started_at;
    }
    if (line.completedAt === undefined && turn.completed_at !== null) {
      line.completedAt = turn.completed_at;
    }
    if (turn.observed_cold_replay_count !== null) {
      line.observedColdReplayCount = turn.observed_cold_replay_count;
    }
    if (turn.observed_cold_replay_uncached_tokens !== null) {
      line.observedColdReplayUncachedTokens =
        turn.observed_cold_replay_uncached_tokens;
    }
    if (turn.observed_hot_replay_cached_tokens !== null) {
      line.observedHotReplayCachedTokens =
        turn.observed_hot_replay_cached_tokens;
    }
    if (turn.observed_hot_replay_count !== null) {
      line.observedHotReplayCount = turn.observed_hot_replay_count;
    }
    if (turn.final_context_tokens !== null) {
      line.finalContextTokens = turn.final_context_tokens;
    }
    if (turn.peak_context_tokens !== null) {
      line.peakContextTokens = turn.peak_context_tokens;
    }
    if (turn.model_context_window !== null) {
      line.modelContextWindow = turn.model_context_window;
    }
  }
}

function repriceTokenUsageLine(line: ThreadUsageLineRecord): ThreadUsageLineRecord {
  // Fork-baseline lines carry inherited context that was billed on the parent
  // thread. Their cost is $0 to this thread by definition — never re-price them
  // from their (large) inherited token counts. Strip catalog/rate/reason fields
  // (as the normal repricing path does) so a $0 "priced" line never carries a
  // stale rate id or priceUnavailableReason.
  if (line.scope === "fork-baseline") {
    const {
      priceUnavailableReason: _forkPriceUnavailableReason,
      pricingCatalogId: _forkPricingCatalogId,
      pricingCatalogVersion: _forkPricingCatalogVersion,
      pricingRateId: _forkPricingRateId,
      requestPricing: _forkRequestPricing,
      cumulativeTotalCostMicros: _forkCumulativeCost,
      ...forkBaseLine
    } = line;
    return {
      ...forkBaseLine,
      cacheWriteInputCostMicros: 0,
      cachedInputCostMicros: 0,
      outputCostMicros: 0,
      priceStatus: "priced",
      totalCostMicros: 0,
      uncachedInputCostMicros: 0,
    };
  }
  // Explicit rates, even incomplete ones, take precedence over reference
  // prices. Legacy rows without this decision can still be repaired below.
  if (line.pricingBasis === "configured-provider") return line;
  const nativeProvider =
    line.provider === "openai"
    || line.provider === "qwen"
    || line.provider === "xai"
    || line.provider === "anthropic"
    || line.provider === "google";
  const reference = !nativeProvider && line.priceStatus !== "priced" ? estimateTokenUsageCost({
    model: line.model, uncachedInputTokens: line.uncachedInputTokens,
    cachedInputTokens: line.cachedInputTokens, outputTokens: line.outputTokens,
    reasoningOutputTokens: line.reasoningOutputTokens, serviceTier: line.serviceTier,
  }) : undefined;
  if (
    !nativeProvider
    && reference?.catalogId !== OPENROUTER_ASSUMED_PRICING_CATALOG_ID
  ) {
    return line;
  }
  // This line already contains the sum of individually priced requests. Its
  // aggregate token count may span multiple context bands, so applying one
  // catalog entry to the whole row would destroy the exact cost. Provider
  // estimates likewise include rates and fees the local catalog cannot infer.
  if (
    line.pricingBasis === "request-components"
    || line.pricingBasis === "provider-reported"
    || line.pricingBasis === "decisions-output-uncharged"
  ) {
    return line;
  }

  const cost = estimateTokenUsageCost({
    at: line.createdAt,
    cacheWriteInputTokens: line.cacheWriteInputTokens,
    cachedInputTokens: line.cachedInputTokens,
    fastMode: line.fastMode,
    inputTokenScope: line.scope === "latest-request" ? "request" : "aggregate",
    model: line.model,
    outputTokens: line.outputTokens,
    reasoningOutputTokens: line.reasoningOutputTokens,
    requestInputTokenCeiling: line.modelContextWindow,
    serviceTier: line.serviceTier,
    uncachedInputTokens: line.uncachedInputTokens,
  });
  const priceUnavailableReason: ThreadUsageLineRecord["priceUnavailableReason"] | undefined =
    cost
      ? undefined
      : resolveTokenUsagePriceUnavailableReason({
          at: line.createdAt,
          cachedInputTokens: line.cachedInputTokens,
          fastMode: line.fastMode,
          inputTokenScope:
            line.scope === "latest-request" ? "request" : "aggregate",
          model: line.model,
          requestInputTokenCeiling: line.modelContextWindow,
          serviceTier: line.serviceTier,
          uncachedInputTokens: line.uncachedInputTokens,
        });
  const {
    priceUnavailableReason: _discardedPriceUnavailableReason,
    pricingCatalogId: _discardedPricingCatalogId,
    pricingCatalogVersion: _discardedPricingCatalogVersion,
    pricingRateId: _discardedPricingRateId,
    ...baseLine
  } = line;

  return {
    ...baseLine,
    cacheWriteInputCostMicros: cost?.cacheWriteInputCostMicros ?? 0,
    cachedInputCostMicros: cost?.cachedInputCostMicros ?? 0,
    currency: cost?.currency ?? line.currency,
    outputCostMicros: cost?.outputCostMicros ?? 0,
    priceStatus: cost ? "priced" : "unpriced",
    provider: cost?.catalogId === OPENROUTER_ASSUMED_PRICING_CATALOG_ID ? line.provider : cost?.provider ?? line.provider,
    ...(priceUnavailableReason ? { priceUnavailableReason } : {}),
    ...(cost?.catalogId ? { pricingCatalogId: cost.catalogId } : {}),
    ...(cost?.catalogVersion ? { pricingCatalogVersion: cost.catalogVersion } : {}),
    ...(cost?.rateId ? { pricingRateId: cost.rateId } : {}),
    ...(cost?.serviceTier && !line.serviceTier ? { serviceTier: cost.serviceTier } : {}),
    totalCostMicros: cost?.totalCostMicros ?? 0,
    uncachedInputCostMicros: cost?.uncachedInputCostMicros ?? 0,
  };
}

function clampTokenCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : 0;
}

// Keep the common live update off stable B-tree keys. SQLite can rewrite an
// index when its columns appear in SET, even if their values are unchanged.
type UsageLineBinding = [column: keyof ThreadUsageLineRow, parameter: string];

const THREAD_USAGE_LINE_STABLE_BINDINGS = Object.entries({
  usage_line_id: "usageLineId",
  usage_turn_id: "usageTurnId",
  provider: "provider",
  account_key: "accountKey",
  backend: "backend",
  thread_id: "threadId",
  parent_thread_id: "parentThreadId",
  turn_id: "turnId",
  source: "source",
  source_item_id: "sourceItemId",
  scope: "scope",
  status: "status",
  created_at: "createdAt",
  completed_at: "completedAt",
  model: "model",
  reasoning_effort: "reasoningEffort",
  service_tier: "serviceTier",
  fast_mode: "fastMode",
  turn_usage_attributed: "turnUsageAttributed",
  settings_source: "settingsSource",
  settings_confidence: "settingsConfidence",
  price_status: "priceStatus",
  currency: "currency",
} satisfies Partial<Record<keyof ThreadUsageLineRow, string>>) as UsageLineBinding[];

const THREAD_USAGE_LINE_ACCOUNTING_BINDINGS = Object.entries({
  input_tokens: "inputTokens",
  cache_write_input_tokens: "cacheWriteInputTokens",
  cached_input_tokens: "cachedInputTokens",
  cache_reads_reported: "cacheReadsReported",
  uncached_input_tokens: "uncachedInputTokens",
  output_tokens: "outputTokens",
  reasoning_output_tokens: "reasoningOutputTokens",
  total_tokens: "totalTokens",
  cumulative_input_tokens: "cumulativeInputTokens",
  cumulative_cache_write_input_tokens: "cumulativeCacheWriteInputTokens",
  cumulative_cached_input_tokens: "cumulativeCachedInputTokens",
  cumulative_uncached_input_tokens: "cumulativeUncachedInputTokens",
  cumulative_output_tokens: "cumulativeOutputTokens",
  cumulative_reasoning_output_tokens: "cumulativeReasoningOutputTokens",
  cumulative_total_tokens: "cumulativeTotalTokens",
  price_unavailable_reason: "priceUnavailableReason",
  pricing_catalog_id: "pricingCatalogId",
  pricing_catalog_version: "pricingCatalogVersion",
  pricing_basis: "pricingBasis",
  pricing_rate_id: "pricingRateId",
  request_pricing: "requestPricing",
  uncached_input_cost_micros: "uncachedInputCostMicros",
  cache_write_input_cost_micros: "cacheWriteInputCostMicros",
  cached_input_cost_micros: "cachedInputCostMicros",
  output_cost_micros: "outputCostMicros",
  total_cost_micros: "totalCostMicros",
  cumulative_total_cost_micros: "cumulativeTotalCostMicros",
} satisfies Partial<Record<keyof ThreadUsageLineRow, string>>) as UsageLineBinding[];

const THREAD_USAGE_LINE_REPLAY_BINDINGS = Object.entries({
  observed_cold_replay_count: "observedColdReplayCount",
  observed_cold_replay_uncached_tokens: "observedColdReplayUncachedTokens",
  observed_hot_replay_cached_tokens: "observedHotReplayCachedTokens",
  observed_hot_replay_count: "observedHotReplayCount",
} satisfies Partial<Record<keyof ThreadUsageLineRow, string>>) as UsageLineBinding[];

// Replay tallies are also stored on the turn. Keep dual-writing the line
// columns for older builds (issue #947), preserving a tally omitted on refresh.
const THREAD_USAGE_LINE_BINDINGS: UsageLineBinding[] = [
  ...THREAD_USAGE_LINE_STABLE_BINDINGS,
  ...THREAD_USAGE_LINE_ACCOUNTING_BINDINGS,
  ...THREAD_USAGE_LINE_REPLAY_BINDINGS,
  ["updated_at", "updatedAt"],
];
const THREAD_USAGE_LINE_CONFLICT_VALUES: Partial<Record<keyof ThreadUsageLineRow, string>> = {
  account_key: "COALESCE(thread_usage_lines.account_key, excluded.account_key)",
  created_at: "MIN(thread_usage_lines.created_at, excluded.created_at)",
  ...Object.fromEntries(THREAD_USAGE_LINE_REPLAY_BINDINGS.map(([column]) =>
    [column, `COALESCE(excluded.${column}, thread_usage_lines.${column})`],
  )),
};
const THREAD_USAGE_LINE_UPSERT_SQL = [
  "INSERT INTO thread_usage_lines (" + THREAD_USAGE_LINE_BINDINGS.map(([column]) => column).join(", ") + ")",
  "VALUES (" + THREAD_USAGE_LINE_BINDINGS.map(([, binding]) => "@" + binding).join(", ") + ")",
  "ON CONFLICT(usage_line_id) DO UPDATE SET",
  THREAD_USAGE_LINE_BINDINGS.filter(([column]) => column !== "usage_line_id").map(([column]) =>
    column + " = " + (THREAD_USAGE_LINE_CONFLICT_VALUES[column] ?? "excluded." + column),
  ).join(", "),
].join(" ");
const UPDATE_LIVE_THREAD_USAGE_SQL = [
  "UPDATE thread_usage_lines SET",
  [
    ...THREAD_USAGE_LINE_ACCOUNTING_BINDINGS.map(([column, parameter]) => column + " = @" + parameter),
    ...THREAD_USAGE_LINE_REPLAY_BINDINGS.map(([column, parameter]) =>
      column + " = COALESCE(@" + parameter + ", " + column + ")",
    ),
    "updated_at = @updatedAt",
  ].join(", "),
  "WHERE usage_line_id = @usageLineId",
].join(" ");

function usageLineBindingsMatch(
  row: ThreadUsageLineRow,
  values: Record<string, unknown>,
  bindings: UsageLineBinding[],
): boolean {
  return bindings.every(([column, parameter]) => row[column] === values[parameter]);
}

function usageLineConflictIsNoOp(
  row: ThreadUsageLineRow,
  values: Record<string, unknown>,
): boolean {
  for (const [column, parameter] of THREAD_USAGE_LINE_STABLE_BINDINGS) {
    if (column === "account_key") {
      if (row.account_key === null && values[parameter] !== null) return false;
      continue;
    }
    if (column === "created_at") {
      if (typeof values[parameter] === "number" && values[parameter] < row.created_at) return false;
      continue;
    }
    if (row[column] !== values[parameter]) return false;
  }
  if (!usageLineBindingsMatch(row, values, THREAD_USAGE_LINE_ACCOUNTING_BINDINGS)) {
    return false;
  }
  for (const [column, parameter] of THREAD_USAGE_LINE_REPLAY_BINDINGS) {
    if (values[parameter] !== null && row[column] !== values[parameter]) return false;
  }
  return true;
}

function toThreadUsageLineRowParams(line: ThreadUsageLineRecord): Record<string, unknown> {
  return {
    backend: line.backend,
    accountKey: line.accountKey ?? null,
    cacheWriteInputCostMicros: line.cacheWriteInputCostMicros ?? 0,
    cacheWriteInputTokens: line.cacheWriteInputTokens ?? 0,
    cachedInputCostMicros: line.cachedInputCostMicros,
    cachedInputTokens: line.cachedInputTokens,
    cacheReadsReported: line.cacheReadsReported ? 1 : null,
    completedAt: line.completedAt ?? null,
    createdAt: line.createdAt,
    cumulativeCachedInputTokens: line.cumulativeCachedInputTokens ?? null,
    cumulativeCacheWriteInputTokens:
      line.cumulativeCacheWriteInputTokens ?? null,
    cumulativeInputTokens: line.cumulativeInputTokens ?? null,
    cumulativeOutputTokens: line.cumulativeOutputTokens ?? null,
    cumulativeReasoningOutputTokens: line.cumulativeReasoningOutputTokens ?? null,
    cumulativeTotalCostMicros: line.cumulativeTotalCostMicros ?? null,
    cumulativeTotalTokens: line.cumulativeTotalTokens ?? null,
    cumulativeUncachedInputTokens: line.cumulativeUncachedInputTokens ?? null,
    currency: line.currency,
    fastMode: typeof line.fastMode === "boolean" ? (line.fastMode ? 1 : 0) : null,
    finalContextTokens: line.finalContextTokens ?? null,
    turnUsageAttributed:
      typeof line.turnUsageAttributed === "boolean"
        ? line.turnUsageAttributed
          ? 1
          : 0
        : null,
    inputTokens: line.inputTokens,
    model: line.model ?? null,
    modelContextWindow: line.modelContextWindow ?? null,
    observedColdReplayCount: line.observedColdReplayCount ?? null,
    observedColdReplayUncachedTokens: line.observedColdReplayUncachedTokens ?? null,
    observedHotReplayCachedTokens: line.observedHotReplayCachedTokens ?? null,
    observedHotReplayCount: line.observedHotReplayCount ?? null,
    outputCostMicros: line.outputCostMicros,
    outputTokens: line.outputTokens,
    peakContextTokens: line.peakContextTokens ?? null,
    parentThreadId: line.parentThreadId ?? null,
    priceStatus: line.priceStatus,
    priceUnavailableReason: line.priceUnavailableReason ?? null,
    provider: line.provider,
    pricingCatalogId: line.pricingCatalogId ?? null,
    pricingCatalogVersion: line.pricingCatalogVersion ?? null,
    pricingBasis: line.pricingBasis ?? null,
    pricingRateId: line.pricingRateId ?? null,
    requestPricing: line.requestPricing ? JSON.stringify(line.requestPricing) : null,
    reasoningEffort: line.reasoningEffort ?? null,
    reasoningOutputTokens: line.reasoningOutputTokens,
    scope: line.scope,
    serviceTier: line.serviceTier ?? null,
    settingsConfidence: line.settingsConfidence ?? null,
    settingsSource: line.settingsSource ?? null,
    source: line.source,
    sourceItemId: line.sourceItemId ?? null,
    startedAt: line.startedAt ?? line.createdAt,
    status: line.status,
    threadId: line.threadId,
    totalCostMicros: line.totalCostMicros,
    totalTokens: line.totalTokens,
    turnId: line.turnId ?? null,
    uncachedInputCostMicros: line.uncachedInputCostMicros,
    uncachedInputTokens: line.uncachedInputTokens,
    updatedAt: Date.now(),
    usageLineId: line.usageLineId,
    usageTurnId: line.usageTurnId ?? null,
  };
}

function toThreadToolInvocationRowParams(
  invocation: ThreadToolInvocationRecord,
): Record<string, unknown> {
  return {
    backend: invocation.backend,
    category: invocation.category,
    completedAt: invocation.completedAt ?? null,
    debugLines: invocation.debugLines,
    errorLines: invocation.errorLines,
    estimatedOutputTokens: invocation.estimatedOutputTokens,
    exitCode: invocation.exitCode ?? null,
    infoLines: invocation.infoLines,
    invocationId: invocation.invocationId,
    findingId: invocation.findingId ?? null,
    itemId: invocation.itemId,
    noisy: invocation.noisy ? 1 : 0,
    noisyReason: invocation.noisyReason ?? null,
    normalizedCommand: invocation.normalizedCommand ?? null,
    observedAt: invocation.observedAt,
    outputChars: invocation.outputChars,
    outputLines: invocation.outputLines,
    outputTruncated: invocation.outputTruncated ? 1 : 0,
    outputState: invocation.outputState ?? null,
    processId: invocation.processId ?? null,
    sessionId: invocation.sessionId ?? null,
    source: invocation.source ?? "live",
    startedAt: invocation.startedAt ?? null,
    status: invocation.status,
    threadId: invocation.threadId,
    toolName: invocation.toolName,
    turnId: invocation.turnId ?? null,
    updatedAt: invocation.updatedAt,
    suggestedPrompt: invocation.suggestedPrompt ?? null,
    warningLines: invocation.warningLines,
  };
}

function toThreadToolInvocationAlertRowParams(
  alert: ThreadToolInvocationAlert,
): Record<string, unknown> {
  return {
    alertId: alert.alertId,
    averageIntervalMs: alert.averageIntervalMs ?? null,
    backend: alert.backend,
    createdAt: alert.createdAt,
    estimatedOutputTokens: alert.estimatedOutputTokens,
    firstObservedAt: alert.firstObservedAt,
    invocationCount: alert.invocationCount,
    invocationIds: alert.invocationIds
      ? JSON.stringify(alert.invocationIds)
      : null,
    kind: alert.kind,
    lastObservedAt: alert.lastObservedAt,
    message: alert.message,
    processId: alert.processId ?? null,
    sessionId: alert.sessionId ?? null,
    severity: alert.severity,
    suggestedPrompt: alert.suggestedPrompt,
    threadId: alert.threadId,
    turnId: alert.turnId ?? null,
    toolName: alert.toolName,
    totalOutputChars: alert.totalOutputChars,
    updatedAt: alert.updatedAt,
    worstInvocationId: alert.worstInvocationId ?? null,
    worstOutputChars: alert.worstOutputChars ?? null,
  };
}

/**
 * Sum background-helper monitor lines contained in a window into one line per
 * parent thread, helper kind, model, price status and rollup step (see
 * `usageRollupStep`), so no rollup straddles a chart bar. The parent
 * is the thread the helper worked for, so the rollup is that thread's spend.
 * The line id is derived from the window, so two owners sharing one ledger
 * produce the same rollup and the viewer counts it once.
 */
function rollUpBackgroundHelperRows(
  rows: Array<ThreadUsageLineRow & {
    activity_started_at: number | null; activity_completed_at: number | null; rollup_count?: number;
  }>,
  window: { from: number; to: number },
): Array<{ line: ThreadUsageLineRecord; rollup: UsageActivityRollup; updatedAt: number }> {
  const step = usageRollupStep(window.from, window.to);
  const groups = new Map<string, { line: ThreadUsageLineRecord; rollup: UsageActivityRollup; updatedAt: number }>();
  for (const row of rows) {
    const started = row.activity_started_at ?? row.created_at;
    const completed = row.activity_completed_at ?? row.created_at;
    const kind = (row.source_item_id ?? "").split(":")[1] || "helper";
    const threadId = row.parent_thread_id ?? row.thread_id;
    const bucket = Math.floor(completed / step) * step;
    // Keep the wire ids compatible with older owners sharing this ledger.
    // Backend belongs in the local grouping key too; viewers already include
    // it when deduplicating the wire id across owners.
    const groupKey = ["monitor-rollup", row.provider, kind, threadId, row.model ?? "",
      row.price_status, row.currency, window.from, window.to, bucket].join(":");
    const usageLineId = row.account_key ? `${groupKey}:${row.account_key}` : groupKey;
    const identity = JSON.stringify([row.backend, usageLineId]);
    const line = threadUsageLineFromRow(row);
    const existing = groups.get(identity);
    if (!existing) {
      groups.set(identity, {
        line: {
          backend: line.backend, provider: line.provider, threadId, usageLineId,
          ...(line.accountKey ? { accountKey: line.accountKey } : {}),
          scope: "monitor", source: line.source, status: "finalized",
          ...(line.model ? { model: line.model } : {}),
          ...(line.modelLabel ? { modelLabel: line.modelLabel } : {}),
          createdAt: started, startedAt: started, completedAt: completed,
          currency: line.currency, priceStatus: line.priceStatus,
          inputTokens: line.inputTokens, cachedInputTokens: line.cachedInputTokens,
          uncachedInputTokens: line.uncachedInputTokens, cacheWriteInputTokens: line.cacheWriteInputTokens,
          outputTokens: line.outputTokens, reasoningOutputTokens: line.reasoningOutputTokens,
          totalTokens: line.totalTokens,
          cachedInputCostMicros: line.cachedInputCostMicros, uncachedInputCostMicros: line.uncachedInputCostMicros,
          cacheWriteInputCostMicros: line.cacheWriteInputCostMicros, outputCostMicros: line.outputCostMicros,
          totalCostMicros: line.totalCostMicros,
        } as ThreadUsageLineRecord,
        rollup: { kind, count: row.rollup_count ?? 1, groupKey },
        updatedAt: row.updated_at,
      });
      continue;
    }
    const sum = existing.line;
    sum.startedAt = Math.min(sum.startedAt ?? started, started);
    sum.createdAt = Math.min(sum.createdAt, started);
    sum.completedAt = Math.max(sum.completedAt ?? completed, completed);
    sum.inputTokens += line.inputTokens;
    sum.cachedInputTokens += line.cachedInputTokens;
    sum.uncachedInputTokens += line.uncachedInputTokens;
    sum.cacheWriteInputTokens = (sum.cacheWriteInputTokens ?? 0) + (line.cacheWriteInputTokens ?? 0);
    sum.outputTokens += line.outputTokens;
    sum.reasoningOutputTokens += line.reasoningOutputTokens;
    sum.totalTokens += line.totalTokens;
    sum.cachedInputCostMicros += line.cachedInputCostMicros;
    sum.uncachedInputCostMicros += line.uncachedInputCostMicros;
    sum.cacheWriteInputCostMicros = (sum.cacheWriteInputCostMicros ?? 0) + (line.cacheWriteInputCostMicros ?? 0);
    sum.outputCostMicros += line.outputCostMicros;
    sum.totalCostMicros += line.totalCostMicros;
    existing.rollup.count += row.rollup_count ?? 1;
    existing.updatedAt = Math.max(existing.updatedAt, row.updated_at);
  }
  return [...groups.values()];
}

function threadUsageLineFromRow(row: ThreadUsageLineRow): ThreadUsageLineRecord {
  return {
    backend: row.backend,
    ...(row.account_key ? { accountKey: row.account_key } : {}),
    cacheWriteInputCostMicros: row.cache_write_input_cost_micros,
    cacheWriteInputTokens: row.cache_write_input_tokens,
    cachedInputCostMicros: row.cached_input_cost_micros,
    cachedInputTokens: row.cached_input_tokens,
    ...(row.cache_reads_reported === 1 ? { cacheReadsReported: true } : {}),
    ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
    createdAt: row.created_at,
    ...(row.cumulative_cached_input_tokens !== null
      ? { cumulativeCachedInputTokens: row.cumulative_cached_input_tokens }
      : {}),
    ...(row.cumulative_cache_write_input_tokens !== null
      ? {
          cumulativeCacheWriteInputTokens:
            row.cumulative_cache_write_input_tokens,
        }
      : {}),
    ...(row.cumulative_input_tokens !== null
      ? { cumulativeInputTokens: row.cumulative_input_tokens }
      : {}),
    ...(row.cumulative_output_tokens !== null
      ? { cumulativeOutputTokens: row.cumulative_output_tokens }
      : {}),
    ...(row.cumulative_reasoning_output_tokens !== null
      ? {
          cumulativeReasoningOutputTokens:
            row.cumulative_reasoning_output_tokens,
        }
      : {}),
    ...(row.cumulative_total_cost_micros !== null
      ? { cumulativeTotalCostMicros: row.cumulative_total_cost_micros }
      : {}),
    ...(row.cumulative_total_tokens !== null
      ? { cumulativeTotalTokens: row.cumulative_total_tokens }
      : {}),
    ...(row.cumulative_uncached_input_tokens !== null
      ? { cumulativeUncachedInputTokens: row.cumulative_uncached_input_tokens }
      : {}),
    currency: row.currency,
    ...(row.fast_mode !== null ? { fastMode: Boolean(row.fast_mode) } : {}),
    ...(row.turn_usage_attributed !== null
      ? { turnUsageAttributed: Boolean(row.turn_usage_attributed) }
      : {}),
    inputTokens: row.input_tokens,
    ...(row.model ? { model: row.model } : {}),
    ...(row.observed_cold_replay_count !== null
      ? { observedColdReplayCount: row.observed_cold_replay_count }
      : {}),
    ...(row.observed_cold_replay_uncached_tokens !== null
      ? {
          observedColdReplayUncachedTokens:
            row.observed_cold_replay_uncached_tokens,
        }
      : {}),
    ...(row.observed_hot_replay_cached_tokens !== null
      ? { observedHotReplayCachedTokens: row.observed_hot_replay_cached_tokens }
      : {}),
    ...(row.observed_hot_replay_count !== null
      ? { observedHotReplayCount: row.observed_hot_replay_count }
      : {}),
    outputCostMicros: row.output_cost_micros,
    outputTokens: row.output_tokens,
    ...(row.parent_thread_id ? { parentThreadId: row.parent_thread_id } : {}),
    priceStatus: row.price_status,
    ...(row.price_unavailable_reason
      ? { priceUnavailableReason: row.price_unavailable_reason }
      : {}),
    provider: row.provider || "openai",
    ...(row.pricing_catalog_id ? { pricingCatalogId: row.pricing_catalog_id } : {}),
    ...(row.pricing_catalog_version
      ? { pricingCatalogVersion: row.pricing_catalog_version }
      : {}),
    ...(row.pricing_basis ? { pricingBasis: row.pricing_basis } : {}),
    ...(row.pricing_rate_id ? { pricingRateId: row.pricing_rate_id } : {}),
    ...(row.request_pricing
      ? { requestPricing: JSON.parse(row.request_pricing) as ThreadUsageLineRecord["requestPricing"] }
      : {}),
    ...(row.reasoning_effort ? { reasoningEffort: row.reasoning_effort } : {}),
    reasoningOutputTokens: row.reasoning_output_tokens,
    scope: row.scope,
    ...(row.service_tier ? { serviceTier: row.service_tier } : {}),
    ...(row.settings_confidence
      ? { settingsConfidence: row.settings_confidence }
      : {}),
    ...(row.settings_source ? { settingsSource: row.settings_source } : {}),
    source: row.source,
    ...(row.source_item_id ? { sourceItemId: row.source_item_id } : {}),
    status: row.status,
    threadId: row.thread_id,
    totalCostMicros: row.total_cost_micros,
    totalTokens: row.total_tokens,
    ...(row.turn_id ? { turnId: row.turn_id } : {}),
    uncachedInputCostMicros: row.uncached_input_cost_micros,
    uncachedInputTokens: row.uncached_input_tokens,
    usageLineId: row.usage_line_id,
    ...(row.usage_turn_id ? { usageTurnId: row.usage_turn_id } : {}),
  };
}

function normalizeStarMapArrangementEntry(
  entry: StarMapArrangementEntry,
): StarMapArrangementEntry {
  const threadKey = normalizeThreadIdentityKey(entry.threadKey);
  return threadKey && threadKey !== entry.threadKey
    ? { ...entry, threadKey }
    : entry;
}

function encodeThreadIdentityKeyForStorage(threadKey: string): string {
  return encodeLegacyThreadIdentityKey(threadKey) ?? threadKey;
}

function encodeStarMapArrangementEntryForStorage(
  entry: StarMapArrangementEntry,
): StarMapArrangementEntry {
  const threadKey = encodeThreadIdentityKeyForStorage(entry.threadKey);
  return threadKey !== entry.threadKey
    ? { ...entry, threadKey }
    : entry;
}

function threadToolInvocationFromRow(
  row: ThreadToolInvocationRow,
): ThreadToolInvocationRecord {
  return {
    backend: row.backend,
    category: row.category,
    ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
    debugLines: row.debug_lines,
    errorLines: row.error_lines,
    estimatedOutputTokens: row.estimated_output_tokens,
    ...(row.exit_code !== null ? { exitCode: row.exit_code } : {}),
    infoLines: row.info_lines,
    invocationId: row.invocation_id,
    ...(row.finding_id ? { findingId: row.finding_id } : {}),
    itemId: row.item_id,
    noisy: Boolean(row.noisy),
    ...(row.noisy_reason ? { noisyReason: row.noisy_reason } : {}),
    ...(row.normalized_command ? { normalizedCommand: row.normalized_command } : {}),
    observedAt: row.observed_at,
    outputChars: row.output_chars,
    outputLines: row.output_lines,
    outputTruncated: Boolean(row.output_truncated),
    ...(row.output_state ? { outputState: row.output_state } : {}),
    ...(row.process_id ? { processId: row.process_id } : {}),
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    source: row.source,
    ...(row.started_at !== null ? { startedAt: row.started_at } : {}),
    status: row.status,
    threadId: row.thread_id,
    toolName: row.tool_name,
    ...(row.turn_id ? { turnId: row.turn_id } : {}),
    updatedAt: row.updated_at,
    ...(row.suggested_prompt ? { suggestedPrompt: row.suggested_prompt } : {}),
    warningLines: row.warning_lines,
  };
}

function threadToolInvocationSummaryFromRow(
  row: ThreadToolInvocationSummaryRow,
): ThreadToolInvocationSummary {
  return {
    category: row.category,
    debugLines: row.debug_lines,
    errorLines: row.error_lines,
    estimatedOutputTokens: row.estimated_output_tokens,
    infoLines: row.info_lines,
    invocationCount: row.invocation_count,
    lastObservedAt: row.last_observed_at,
    noisyInvocationCount: row.noisy_invocation_count,
    outputChars: row.output_chars,
    outputLines: row.output_lines,
    toolName: row.tool_name,
    warningLines: row.warning_lines,
  };
}

function threadToolInvocationAlertFromRow(
  row: ThreadToolInvocationAlertRow,
): ThreadToolInvocationAlert {
  return {
    alertId: row.alert_id,
    ...(row.average_interval_ms !== null
      ? { averageIntervalMs: row.average_interval_ms }
      : {}),
    backend: row.backend,
    createdAt: row.created_at,
    estimatedOutputTokens: row.estimated_output_tokens,
    firstObservedAt: row.first_observed_at,
    invocationCount: row.invocation_count,
    ...(row.invocation_ids
      ? { invocationIds: readStringArrayJson(row.invocation_ids) }
      : {}),
    kind: row.kind,
    lastObservedAt: row.last_observed_at,
    message: row.message,
    ...(row.process_id ? { processId: row.process_id } : {}),
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    severity: row.severity,
    suggestedPrompt: row.suggested_prompt,
    threadId: row.thread_id,
    ...(row.turn_id ? { turnId: row.turn_id } : {}),
    toolName: row.tool_name,
    totalOutputChars: row.total_output_chars,
    updatedAt: row.updated_at,
    ...(row.worst_invocation_id
      ? { worstInvocationId: row.worst_invocation_id }
      : {}),
    ...(row.worst_output_chars !== null
      ? { worstOutputChars: row.worst_output_chars }
      : {}),
  };
}

function threadToolAnalysisFromRow(
  row: ThreadToolAnalysisRow,
): ThreadToolAnalysisCoverage {
  return {
    analyzedAt: row.analyzed_at,
    analyzerVersion: row.analyzer_version,
    completeness: row.completeness,
    entryCount: row.entry_count,
    invocationCount: row.invocation_count,
    missingOutputCount: row.missing_output_count,
    pageCount: row.page_count,
    ...(row.scanned_through ? { scannedThrough: row.scanned_through } : {}),
    ...(row.explanation ? { explanation: row.explanation } : {}),
  };
}

function sameMcpConnectionSet(left: readonly string[], right: readonly string[]): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return leftSet.size === rightSet.size && [...leftSet].every((id) => rightSet.has(id));
}

function readStringArrayJson(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
}

function threadPricingSummaryFromRow(row: ThreadPricingSummaryRow): ThreadPricingSummary {
  return {
    backend: row.backend,
    cachedInputTokens: row.cached_input_tokens,
    currency: row.currency,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    pricedUsageLineCount: row.priced_usage_line_count,
    provider: row.provider || "openai",
    reasoningOutputTokens: row.reasoning_output_tokens,
    threadId: row.thread_id,
    totalCostMicros: row.total_cost_micros,
    totalTokens: row.total_tokens,
    uncachedInputTokens: row.uncached_input_tokens,
    unpricedUsageLineCount: row.unpriced_usage_line_count,
    updatedAt: row.updated_at,
    usageLineCount: row.usage_line_count,
  };
}

export type OverlayStoreLike = Pick<
  SqliteOverlayStore,
  | "reconcileNavigationSnapshot"
  | "markThreadSeen"
  | "addLinkedDirectory"
  | "removeLinkedDirectory"
  | "replaceWorkspaceLinkedDirectory"
  | "getThreadExecutionMode"
  | "getThreadOverlayState"
  | "readThreadSettlementPlacement"
  | "getThreadOverlayStates"
  | "setAcpWorktreeDirectory"
  | "persistThreadUsageActivity"
  | "upsertManagedReviewEntry"
  | "readAgentReviewBudget"
  | "claimAgentReview"
  | "rearmAgentReviews"
  | "recordAgentReviewRepair"
  | "consumeManagedReviewContexts"
  | "upsertThreadUsageLine"
  | "readThreadPricing"
  | "readLatestThreadUsageModel"
  | "upsertThreadToolInvocation"
  | "markThreadToolInvocationNoisy"
  | "upsertThreadToolInvocationAlert"
  | "readThreadToolAccounting"
  | "persistThreadToolHistoryAnalysis"
  | "readRecentThreadToolInvocations"
  | "upsertThreadSubAgent"
  | "getThreadSubAgent"
  | "listThreadSubAgents"
  | "listActiveThreadSubAgents"
  | "dismissFailedThreadSubAgents"
  | "listArchiveActiveSubAgentThreadIds"
  | "readThreadSubAgentRevision"
  | "listThreadSubAgentsByMonitorIdPrefix"
  | "getThreadSubAgents"
  | "readThreadSubAgentLensCounts"
  | "listThreadSubAgentLensPage"
  | "listThreadSubAgentPage"
  | "listEndedThreadTaskMonitors"
  | "readThreadTokenMiserGateTotals"
  | "setThreadReaction"
  | "setThreadLock"
  | "setThreadArchiveTombstone"
  | "setThreadScheduledStart"
  | "setThreadPin"
  | "setThreadsSettled"
  | "setThreadsSnoozed"
  | "setThreadParent"
  | "setThreadAgent"
  | "setQueuedThreadAgentChange"
  | "setThreadTokenMiser"
  | "setThreadKeepCheckoutAwake"
  | "setThreadMonitorJobSuggestions"
  | "setThreadJobMonitorCreation"
  | "claimMonitorJobSuggestion"
  | "setThreadHandoffOrigin"
  | "setThreadForkOrigin"
  | "reorderThreadPins"
  | "updateSubthreadOrder"
  | "setSubthreadsCollapsed"
  | "setDirectoryPin"
  | "reorderDirectoryPins"
  | "setDirectoryThreadsCollapsed"
  | "setDirectoryForgeAutomation"
  | "setRemoteDirectoryThreadsCollapsed"
  | "readRemoteDirectoryOverlays"
  | "getDirectoryOverlayState"
  | "readAllDirectoryOverlays"
  | "setThreadPullRequests"
  | "detachThreadPullRequest"
  | "setThreadPullRequestAutoFixOff"
  | "addThreadPullRequestReference"
  | "readPrStatusCache"
  | "writePrStatusCacheEntries"
  | "readPrLookupCache"
  | "writePrLookupCacheEntry"
  | "upsertWorktreeSnapshot"
  | "setThreadExecutionMode"
  | "setThreadModelSettings"
  | "setThreadMessagingPdfToolCatalogVersion"
  | "setThreadMcpConnectionIds"
  | "setThreadPrAutoDispatchEnabled"
  | "syncThreadPrAutoDispatchCandidates"
  | "syncThreadPrAutoDispatchCandidatesBatch"
  | "readForgeThreads"
  | "getPrAutoDispatchCandidateWinner"
  | "listPrAutoDispatchCandidates"
  | "resetThreadPrAutoDispatchForOperator"
  | "hasPrAutoFixFingerprintBlockingSchedule"
  | "scheduleThreadPrAutoDispatch"
  | "beginThreadPrAutoDispatch"
  | "getPrAutoDispatchBudgetStatus"
  | "peekPrAutoDispatchBudgetStatus"
  | "resumePrAutoDispatchBudget"
  | "reserveThreadPrAutoDispatchBudget"
  | "rejectThreadPrAutoDispatchForBudget"
  | "getThreadPrAutoDispatchLease"
  | "claimMergeConflictWorkflow"
  | "refundThreadPrAutoDispatch"
  | "renewThreadPrAutoDispatchLease"
  | "finishThreadPrAutoDispatch"
  | "cancelThreadPrAutoDispatch"
  | "cancelPendingThreadPrAutoDispatchForPr"
  | "resolveThreadPrAutoDispatchIncident"
  | "getThreadPrAutoDispatchPending"
  | "listPendingThreadPrAutoDispatches"
  | "recoverOrphanedThreadPrAutoDispatches"
  | "getThreadPrAutoDispatchAttemptCount"
  | "registerThreadPrStatusWatch"
  | "isThreadPrStatusWatchClaimActive"
  | "retireArchivedThreadPrAutomation"
  | "hasActiveChecksWatch"
  | "claimThreadPrStatusWatches"
  | "releaseThreadPrStatusWatch"
  | "renewThreadPrStatusWatchLease"
  | "finishThreadPrStatusWatch"
  | "advanceThreadPrStatusWatches"
  | "listActiveThreadPrStatusWatches"
  | "listAllActivePrStatusWatches"
  | "listThreadPrStatusWatchHistory"
  | "cancelThreadPrStatusWatch"
  | "cancelThreadPrStatusWatchesForPr"
  | "observeThreadPrTerminalWatches"
  | "observeThreadPrQueueRemovalWatches"
  | "listPendingPrTerminalWatchObservations"
  | "claimThreadPrTerminalWatches"
  | "finishThreadPrTerminalWatch"
  | "listPendingPrTerminalWatchPrKeys"
  | "listAllActiveThreadPrStatusWatches"
  | "canonicalizeThreadPrStatusWatchKeys"
  | "turnOffCodexFastEverywhere"
  | "setThreadExpectedBranch"
  | "setThreadObservedBranch"
  | "retainThreadBranchDrift"
  | "appendPermissionTransition"
  | "appendMessagingBindingTransition"
  | "appendTurnFailure"
  | "setTurnFailureCodexInvalidIdRecovery"
  | "appendQuestionnaireActivity"
  | "appendLaunchedThread"
  | "appendThreadRewind"
  | "markThreadRewindUndone"
  | "getLaunchpadDefaults"
  | "setLaunchpadDefaults"
  | "getNavigationBrowseMode"
  | "setNavigationBrowseMode"
  | "getDirectoryLaunchpad"
  | "listDirectoryLaunchpads"
  | "mutateDirectoryLaunchpad"
  | "upsertDirectoryLaunchpad"
  | "resetDirectoryLaunchpad"
> & {
  setThreadWorktreeRegistration?: SqliteOverlayStore["setThreadWorktreeRegistration"];
  rememberLaunchpadStickyState?: SqliteOverlayStore["rememberLaunchpadStickyState"];
  getThreadListingOverlayStates?: SqliteOverlayStore["getThreadListingOverlayStates"];
  setThreadCodexEnvironmentRuntime?: SqliteOverlayStore["setThreadCodexEnvironmentRuntime"];
  setThreadCodexEnvironmentActionLiveOutput?: SqliteOverlayStore["setThreadCodexEnvironmentActionLiveOutput"];
  dropThreadCodexEnvironmentActionLiveOutput?: SqliteOverlayStore["dropThreadCodexEnvironmentActionLiveOutput"];
  flushThreadCodexEnvironmentActionLiveOutputs?: SqliteOverlayStore["flushThreadCodexEnvironmentActionLiveOutputs"];
  listThreadOverlaysWithCodexEnvironmentRuntime?: SqliteOverlayStore["listThreadOverlaysWithCodexEnvironmentRuntime"];
  listThreadArchiveStates?: SqliteOverlayStore["listThreadArchiveStates"];
  listThreadArchiveStatesFor?: SqliteOverlayStore["listThreadArchiveStatesFor"];
  upsertWorktreeSnapshots?: SqliteOverlayStore["upsertWorktreeSnapshots"];
  observeArchivedThreads?: SqliteOverlayStore["observeArchivedThreads"];
  forgetThreadArchiveStates?: SqliteOverlayStore["forgetThreadArchiveStates"];
  upsertThreadMessageOrigin?: SqliteOverlayStore["upsertThreadMessageOrigin"];
  readThreadMessageOrigins?: SqliteOverlayStore["readThreadMessageOrigins"];
  setPinnedGroupCollapsed?: SqliteOverlayStore["setPinnedGroupCollapsed"];
  getAutomaticArchiveRetiredNoticeSeenSync?: SqliteOverlayStore["getAutomaticArchiveRetiredNoticeSeenSync"];
  markAutomaticArchiveRetiredNoticeSeen?: SqliteOverlayStore["markAutomaticArchiveRetiredNoticeSeen"];
  hasArchivedThreadsSync?: SqliteOverlayStore["hasArchivedThreadsSync"];
  setNavigationResumeState?: SqliteOverlayStore["setNavigationResumeState"];
  listRecentThreadLockNotes?: SqliteOverlayStore["listRecentThreadLockNotes"];
  rememberRecentThreadLockNote?: SqliteOverlayStore["rememberRecentThreadLockNote"];
  forgetRecentThreadLockNote?: SqliteOverlayStore["forgetRecentThreadLockNote"];
  readLocalThreadAttachmentsForPr?: SqliteOverlayStore["readLocalThreadAttachmentsForPr"];
  listLocalThreadPullRequestAttachments?: SqliteOverlayStore["listLocalThreadPullRequestAttachments"];
  readThreadsSpendUsd?: SqliteOverlayStore["readThreadsSpendUsd"];
  readThreadsUsageSince?: SqliteOverlayStore["readThreadsUsageSince"];
  markThreadsSeen?: SqliteOverlayStore["markThreadsSeen"];
  setThreadsPin?: SqliteOverlayStore["setThreadsPin"];
  setThreadsLock?: SqliteOverlayStore["setThreadsLock"];
  mutateThreadReactions?: SqliteOverlayStore["mutateThreadReactions"];
  readCodexArtifactCursor?: SqliteOverlayStore["readCodexArtifactCursor"];
  setCodexArtifactCursor?: SqliteOverlayStore["setCodexArtifactCursor"];
  clearCodexArtifactCursor?: SqliteOverlayStore["clearCodexArtifactCursor"];
};

function reliableSubAgentCompletionBoundary(
  subAgent: ThreadSubAgentSummary,
): number {
  return Number.isFinite(subAgent.updatedAt)
    && subAgent.updatedAt >= subAgent.createdAt
    ? subAgent.updatedAt
    : subAgent.createdAt;
}

function subAgentHasTerminalEvidence(subAgent: ThreadSubAgentSummary): boolean {
  return (
    subAgent.status === "success"
    || subAgent.status === "failure"
    || subAgent.status === "cancelled"
    || subAgent.status === "failed"
    || subAgent.outcome !== undefined
    || subAgent.completionSource !== undefined
  );
}

/**
 * What a launchpad row contributes to the navigation index's directory set:
 * nothing unless it passes the same presence test as the index read in
 * `readNavigationQueryIndex`, otherwise its kind, label and path.
 */
function launchpadDirectoryIdentity(
  launchpad: DirectoryLaunchpadOverlayState | undefined,
): string | undefined {
  if (!launchpad) {
    return undefined;
  }
  return hasPersistableLaunchpadState(launchpad)
    ? JSON.stringify([launchpad.directoryKind, launchpad.directoryLabel, launchpad.directoryPath ?? null, launchpad.registeredAt != null])
    : undefined;
}
