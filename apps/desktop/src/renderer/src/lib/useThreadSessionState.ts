import { useSetupApprovalKeys } from "./useSetupProposals";
import { failedTranscriptRead, type FailedTranscriptRead, type TranscriptReadFailure } from "./transcript-read-failure";
import { evaluateBoundedWindowContinuity, recordObservedLiveTurn } from "./bounded-window-continuity";
import { collectTranscriptMetrics } from "./transcript-metrics";
import { codexAudioFilePart } from "@pwragent/shared/codex-audio";
import { summarizeActivityLifecycle } from "@pwragent/shared/activity-lifecycle";
import { recordTranscriptPrefix } from "./transcript-append";
import { projectOpaqueLiveToolReplay, retainUnacknowledgedLiveToolDetails } from "./live-tool-replay";
import { appendAssistantText } from "./assistant-text-stream";
import type { AppServerThreadTurnRecoveryStatus } from "@pwragent/shared/turn-recovery";
import {
  codexFileReferenceMimeTypes,
  codexMentionFilePart,
  isCodexFileReferencePreamble,
} from "@pwragent/shared/attached-file-references";
import {
  evaluateHydrationThinkingSettlement,
  hydrationLifecycleChanged,
  isAutoCompactionActive,
  isCurrentHydration,
  transitionHydratedActiveTurn,
  transitionHydratedInteractions,
  transitionThreadHydration,
  type ThreadActiveTurnState,
  type ThreadAutoCompactionStatus,
  type ThreadHydrationState,
  type ThreadLiveLifecycleVersion,
  type PendingRequestResolution,
  resolvesHydratedRequest,
  type ThreadPendingInteractionState,
} from "./thread-session-transitions";
import { useCodexBackgroundTerminals, type BackgroundTerminalView } from "./useCodexBackgroundTerminals";
import {
  activityDetailsMatch,
  canHaveCommandActions,
  firstReplayDetailId,
  hasOpaqueCommandId,
  normalizeCommandDetailIds,
} from "./activity-detail-match";
import {
  safetyReviewStatusText,
  transitionSafetyBuffering,
  type SafetyBufferingState,
} from "./safety-buffering-session";
import { applyThreadUsageDisplay, readThreadUsageDisplay, useThreadUsageDisplay } from "./useThreadUsageDisplay";
import { backgroundThinkingRecheckAt, hasPendingInteraction, ThreadSessionCache } from "./thread-session-cache";
import { staleSleepStartWork } from "./stale-sleep-start-work";
import { transcriptMergeWork } from "./transcript-merge-work";
import {
  anchorTurnUsageEntries,
  reconcileCompletedTurnUsageEntries,
  tokenUsageActivityScope,
  turnUsageEntryTurnId,
  isTerminalTurnMetadata,
} from "@pwragent/shared/thread-usage-display";
import { finalTurnOutputText } from "@pwragent/shared/turn-output";
import { readUuidV7Timestamp } from "@pwragent/shared/uuid-v7";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type {
  AppServerNotification,
  AppServerBackendKind,
  AppServerMcpElicitationRequestNotification,
  AppServerPendingRequestNotification,
  AppServerReadThreadResponse,
  AppServerThreadActivityDetail,
  AppServerThreadActivityEntry,
  AppServerToolRequestUserInputNotification,
  AppServerThreadEntry,
  AppServerThreadMessage,
  AppServerThreadMessageEntry,
  AppServerThreadMessageOrigin,
  AppServerThreadMessagePart,
  AppServerThreadReasoningEntry,
  AppServerThreadReviewEntry,
  AppServerTransientThreadMessageEntry,
  AppServerThreadTurnMetadata,
  AppServerThreadImagePart,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  applyCodexReasoningDelta,
  buildCodexHookPromptEntry,
  codexFileImagePlaceholder,
  codexItemTimes,
  codexMemoryCitation,
  buildCodexReasoningEntry,
  hasReasoningEntryText,
  type CodexReasoningDeltaNotification,
} from "@pwragent/shared/codex-protocol-items";
import { matchesMcpElicitationCompletion, normalizeMcpElicitationMode } from "@pwragent/shared/mcp-elicitation-purpose";
import type { MessagingChannelKind, MessagingConversationKind } from "@pwragent/shared/contracts/messaging";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { isAcpBackendId, isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { isCelestialIconId } from "@pwragent/shared/contracts/celestial";
import { isProviderResponseBlockEntry } from "@pwragent/shared/provider-response-block";
import { threadTodoMessageOriginFromUnknown } from "@pwragent/shared/contracts/thread-todos";
import type { DesktopApi } from "./desktop-api";
import { readRendererFederationTarget } from "./federation-window";
import { isPendingEntryId } from "./pending-entry-id";
import { isPendingCodexBrowserCompletion } from "../features/thread-detail/codex-browser-completion";
import {
  agentEventThreadIdentityKey,
  threadSummaryIdentityKey,
} from "./federated-thread-events";
import {
  createQuestionnaireState,
  refreshQuestionnaireOrigin,
  type PendingQuestionnaireState,
} from "@pwragent/shared/questionnaire";
import { pendingRequestWaitsOnCodexWorker } from "@pwragent/shared/pending-request-response";
import { normalizeReviewDisplayText } from "../../../shared/review-command";
import { reviewFieldsFromItem } from "@pwragent/shared/review-output";
import {
  createMcpElicitationState,
  type PendingMcpInteractionState,
} from "@pwragent/shared/mcp-elicitation";
import {
  appendCommandOutputDelta,
  appendCommandOutputDeltas,
  buildFileChangeOutputEntry,
  buildFileChangePatchDetails,
  buildFileChangePatchEntry,
  buildLiveActivityEntry,
  buildLiveToolDetails,
  buildMcpProgressDetail,
  buildTaskMonitorUsageActivityEntry,
  buildTokenUsageActivityEntry,
  cancelUnfinishedActivityDetail,
  formatChangedFileSummary,
  getNotificationItem,
  isTerminalActivityStatus,
  mergeActivityDetails,
  mergeCoalescedActivityDetails,
  preserveLiveSleepOutcomes,
  reconcileActivityOutputFiles,
  parseFileChangeOutput,
  readRendererSequence,
  commandActionParentId,
  hasTranscriptFileDiff,
  summarizeLiveActivity,
  withRendererSequence,
} from "../features/thread-detail/live-transcript-activity";
import {
  capAtTurnAnswer,
  insertRowsAboveTurnAnswers,
  isTurnAnswer,
  lateWorkBelongsAboveAnswer,
} from "../features/thread-detail/turn-answer-placement";
import { DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT, threadHistoryPageLimit } from "./thread-history-limits";
import {
  appendTranscriptHistoryPage,
  combineTranscriptEntries,
  combineTranscriptMessages,
  combineTranscriptResponse,
  createTranscriptHistoryIndex,
  createTranscriptReviewPresentation,
  prependTranscriptHistoryPage,
  reviseArchivedOutputFiles,
  type LoadedTranscriptHistory,
  type TranscriptHistoryIndex,
} from "./segmented-transcript";
import { applyCorrespondenceRevision, isCorrespondenceMessage } from "./transcript-correspondence";
import { normalizeTranscriptText } from "./transcript-review-presentation";
import { hasMatchingReplayReview, isReviewStartEntry, reviewEntriesMatch, reviewEntryLabels } from "./transcript-review-matching";

const EMPTY_EXPANDED_TRANSCRIPT_ACTIVITY_IDS: string[] = [];
const EMPTY_EXPANDED_TRANSCRIPT_WORK_PHASE_GROUP_IDS: string[] = [];
const OWN_UPDATE_IDLE_GRACE_MS = 1_500;
const WARM_TAIL_ROWS = 2 * DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT;
const SUPPORTED_APPROVAL_REQUEST_METHODS = new Set([
  "turn/requestApproval",
  "review/requestApproval",
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
]);

export type TranscriptRowPosition = {
  key: string;
  within: number;
};

export type ThreadViewportState = {
  row?: TranscriptRowPosition;
  distanceFromBottom: number;
  isGluedToBottom?: boolean;
  scrollTop: number;
};

export type ThreadContextWindowState = {
  cachedInputTokens?: number;
  cost?: { amount: number; currency: string };
  cumulativeCachedInputTokens?: number;
  cumulativeInputTokens?: number;
  cumulativeOutputTokens?: number;
  cumulativeReasoningOutputTokens?: number;
  cumulativeTotalTokens?: number;
  inputTokens?: number;
  modelContextWindow: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  remainingPercent?: number;
  remainingTokens?: number;
  totalTokens: number;
  usedPercent: number;
};

type TokenUsageBreakdown = {
  cachedInputTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  totalTokens?: number;
};

type TurnUsageAccumulator = {
  baseline?: TokenUsageBreakdown;
  latestUsage?: TokenUsageBreakdown;
  turnId: string;
  usage?: TokenUsageBreakdown;
};

type RecentlyCompletedTurnUsage = {
  accumulator?: TurnUsageAccumulator;
  // Keep one accounting baseline when there is no cached transcript row.
  entry?: AppServerThreadActivityEntry;
  turn: AppServerThreadTurnMetadata;
};

type PendingTurnUsage = {
  accumulator?: TurnUsageAccumulator;
  entry: AppServerThreadActivityEntry;
};

type ThreadSessionEntry = ThreadActiveTurnState & ThreadPendingInteractionState & {
  autoCompaction?: ThreadAutoCompactionStatus;
  turnRecovery?: AppServerThreadTurnRecoveryStatus;
  completionHydrationRetries: number;
  contextWindow?: ThreadContextWindowState;
  failedRead?: FailedTranscriptRead;
  expectOwnUpdate: boolean;
  failedHydrationVersion?: string;
  /** Read ahead of selection by a sidebar hover and not opened since. */
  prefetched?: boolean;
  hydratedEnvironmentSetupVersion?: string;
  hydratedInitialHistoryLimit?: number;
  hydratedUpdatedAt?: number;
  hydratedStreamRecoveryVersion?: number;
  /**
   * A read from the thread's owner has replaced `response` at least once.
   * Until then `response` may hold only live events that arrived first.
   */
  hydratedFromOwner?: true;
  /**
   * Operator explicitly expanded full details (`Load details`) for this open
   * remote session; subsequent automatic refreshes stay in full-detail mode
   * instead of re-collapsing behind a narrow deferred window.
   */
  detailsLoaded?: true;
  initialLoadDurationMs?: number;
  interacted: boolean;
  lastTouchedAt: number;
  /**
   * The live transcript version when the read behind `response` was issued.
   * Live items observed after it cannot be in that read.
   */
  liveCaptureVersion?: number;
  loadedHistory?: LoadedTranscriptHistory;
  /**
   * Counts restarts of older-page history. An older page requested before a
   * restart belongs to a window the session no longer shows and is dropped.
   */
  loadedHistoryResets?: number;
  loading: boolean;
  loadingMore: boolean;
  /**
   * Turns `response` holds from provider pages, as distinct from rows seen
   * only on the live stream. A page is a contiguous run of turns, so a newest
   * page that shares one of these turns continues the tail without a gap.
   */
  providerPageTurnIds?: ReadonlySet<string>;
  providerPageAnchorTurnId?: string;
  needsHydrationAfterCompletion: boolean;
  activeTurnStartedSequence?: { turnId: string; sequence: number };
  nextLiveEntrySequence: number;
  // ThreadView's completed live aggregates live in a keyed ref store. State
  // keeps only its observable revision/count so one append stays O(1).
  retainedLiveEntryCount: number;
  retainedLiveEntryVersion: number;
  recentlyCompletedTurnUsage?: RecentlyCompletedTurnUsage;
  optimisticEntries: AppServerThreadEntry[];
  pendingAssistantMessage?: AppServerThreadMessageEntry;
  // Streaming deltas for active command output, file-change output, and
  // reasoning stay decoupled from `optimisticEntries` (matching
  // `pendingAssistantMessage`) so high-frequency chunks never re-trigger
  // `pruneOptimisticEntries` or `mergeTranscriptEntries` across historical rows.
  pendingCommandOutputs?: ReadonlyMap<string, string>;
  pendingFileChangeEntries?: ReadonlyMap<string, AppServerThreadActivityEntry>;
  pendingReasoningEntries?: ReadonlyMap<string, AppServerThreadReasoningEntry>;
  // A browser marker stays outside the transcript until its item completes
  // or a later delta establishes that it is ordinary commentary.
  browserCompletionDrafts?: ReadonlyMap<string, AppServerThreadMessageEntry>;
  pendingReviewSubmissions?: ReadonlySet<symbol>;
  // A review may take focus before the parent turn's terminal event arrives.
  pendingUsageByTurn?: ReadonlyMap<string, PendingTurnUsage>;
  /** Bounded turnId -> rootTurnId map learned from live turn notifications. */
  turnRootIds?: ReadonlyMap<string, string>;
  settledTransientMessages: AppServerTransientThreadMessageEntry[];
  transientMessage?: AppServerTransientThreadMessageEntry;
  response?: AppServerReadThreadResponse;
  /** The running turn's output is held for a provider safety review. */
  safetyBuffering?: SafetyBufferingState;
  // Lightweight reading state belongs beside the bounded transcript cache.
  // ThreadView is allowed to unmount while thread navigation resolves.
  expandedTranscriptActivityIds?: string[];
  expandedTranscriptWorkPhaseGroupIds?: string[];
  renderedTranscriptEntryLimit?: number;
  staleThinkingRecheckAt?: number;
  thinkingSinceAt?: number;
  viewport?: ThreadViewportState;
};

type ThinkingStateReason = {
  entryId?: string;
  entryStatus?: string;
  entryType?: AppServerThreadEntry["type"];
  kind:
    | "activeTurn"
    | "backendActive"
    | "liveOptimisticEntry"
    | "pendingAssistantMessage"
    | "pendingMcpInteraction"
    | "pendingRequest"
    | "pendingStatus"
    | "transientMessage"
    | "pendingUserInput";
  turnId?: string;
  turnStatus?: string;
};

/** An open slower than this, from read to the frame after commit, is logged. */
const SLOW_THREAD_HYDRATION_MS = 1_000;

/**
 * Logs a slow thread open after the frame that shows its transcript. The
 * owner's read time, the IPC round trip, and the total split it between the
 * main process, the bridge, and rendering.
 */
function reportSlowThreadHydration(params: {
  logRendererDiagnostic: DesktopApi["logRendererDiagnostic"];
  backend: string;
  threadId: string;
  startedAt: number;
  readRoundTripMs: number;
  mainReadMs: number | undefined;
  entries: number;
}): void {
  const { logRendererDiagnostic, startedAt, ...details } = params;
  if (!logRendererDiagnostic || typeof requestAnimationFrame !== "function") return;
  // A hidden window runs no animation frames, so the wait would count the
  // time it spent hidden as rendering.
  if (typeof document === "undefined" || document.visibilityState !== "visible") return;
  let hiddenBeforeFrame = false;
  const onVisibilityChange = () => {
    hiddenBeforeFrame = true;
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  requestAnimationFrame(() => setTimeout(() => {
    document.removeEventListener("visibilitychange", onVisibilityChange);
    const totalMs = Math.round(performance.now() - startedAt);
    if (hiddenBeforeFrame || totalMs < SLOW_THREAD_HYDRATION_MS) return;
    void logRendererDiagnostic({
      level: "info",
      message: "slow thread hydration",
      details: { ...details, totalMs },
    }).catch(() => undefined);
  }, 0));
}

function createEmptyThreadSessionEntry(): ThreadSessionEntry {
  return {
    completionHydrationRetries: 0,
    expectOwnUpdate: false,
    interacted: false,
    lastTouchedAt: Date.now(),
    loading: false,
    loadingMore: false,
    needsHydrationAfterCompletion: false,
    nextLiveEntrySequence: 1,
    retainedLiveEntryCount: 0,
    retainedLiveEntryVersion: 0,
    optimisticEntries: [],
    settledTransientMessages: [],
  };
}

function mergeItems<T extends { id: string }>(olderItems: T[], newerItems: T[]): T[] {
  const deduped = new Map<string, T>();

  for (const item of [...olderItems, ...newerItems]) {
    deduped.set(item.id, item);
  }

  return [...deduped.values()];
}

function transcriptMessagesForEntries(
  entries: AppServerThreadEntry[],
  ...messageSources: AppServerThreadMessage[][]
): AppServerThreadMessage[] {
  const messagesById = new Map(
    messageSources.flat().map((message) => [message.id, message] as const)
  );

  return entries.flatMap((entry) => {
    if (entry.type !== "message") {
      return [];
    }

    const message = messagesById.get(entry.id);
    return message
      ? [message]
      : [{
          id: entry.id,
          role: entry.role,
          text: entry.text,
          ...(entry.parts ? { parts: entry.parts } : {}),
          ...codexItemTimes(entry),
          ...(entry.memoryCitation ? { memoryCitation: entry.memoryCitation } : {}),
          ...(entry.origin ? { origin: entry.origin } : {}),
          ...(entry.createdAt !== undefined
            ? { createdAt: entry.createdAt }
            : {}),
        }];
  });
}

function mergeFinalizedUsageEntry(
  olderItems: AppServerThreadEntry[],
  usageEntry: AppServerThreadActivityEntry,
  options: { replaceCompleted?: boolean } = {},
): AppServerThreadEntry[] {
  const existingEntry = olderItems.find((entry) => entry.id === usageEntry.id);
  if (
    !options.replaceCompleted &&
    existingEntry &&
    existingEntry.type === "activity" &&
    isTokenUsageActivityEntry(existingEntry) &&
    existingEntry.status === "completed"
  ) {
    return olderItems;
  }

  return mergeItems(olderItems, [usageEntry]);
}

function removePendingTurnUsage(
  pendingUsageByTurn: ThreadSessionEntry["pendingUsageByTurn"],
  turnId: string | undefined,
): ThreadSessionEntry["pendingUsageByTurn"] {
  if (turnId === undefined || !pendingUsageByTurn?.has(turnId)) return pendingUsageByTurn;
  if (pendingUsageByTurn.size === 1) return undefined;
  const remaining = new Map(pendingUsageByTurn);
  remaining.delete(turnId);
  return remaining;
}

function persistFinalizedUsageEntry(params: {
  backend: AppServerBackendKind;
  desktopApi?: DesktopApi;
  entry?: AppServerThreadActivityEntry;
  threadId: string;
}): void {
  if (
    !params.entry ||
    params.entry.status !== "completed" ||
    (tokenUsageActivityScope(params.entry) !== "turn" &&
      !isDurableMonitorUsageActivity(params.entry))
  ) {
    return;
  }

  void params.desktopApi?.persistThreadUsageActivity?.({
    backend: params.backend,
    threadId: params.threadId,
    activity: params.entry,
  }).catch(() => {
    // Usage display is still correct for the live session; retry on later final updates.
  });
}

function isTerminalTurnEntry(entry: AppServerThreadEntry): boolean {
  if (entry.type === "review") {
    return !isReviewStartEntry(entry);
  }

  return (
    isTokenUsageActivityEntry(entry) ||
    entry.type === "message" &&
    entry.role === "assistant" &&
    entry.phase === "final"
  );
}

function isTokenUsageActivityEntry(entry: AppServerThreadEntry): boolean {
  return (
    entry.type === "activity" &&
    (entry.id.startsWith("live-token-usage-") ||
      entry.id.startsWith("live-turn-usage-") ||
      entry.summary.startsWith("Turn usage:") ||
      entry.summary.startsWith("Usage:") ||
      entry.summary.startsWith("Latest request usage:"))
  );
}

function isMonitorUsageActivityEntry(
  entry: AppServerThreadEntry
): entry is AppServerThreadActivityEntry {
  return (
    entry.type === "activity" &&
    (entry.summary.startsWith("Monitor usage:") ||
      entry.summary.startsWith("Monitor usage so far:"))
  );
}

function isDurableMonitorUsageActivity(
  entry: AppServerThreadEntry
): entry is AppServerThreadActivityEntry {
  return entry.type === "activity" && entry.summary.startsWith("Monitor usage:");
}







/**
 * Treat completed turn usage as one terminal transcript projection.
 *
 * The renderer can briefly own three views of the same accounting: a live
 * per-request row, the turn-total placeholder frozen by turn/completed, and
 * the main-process pricing line after its last async usage observation. Keep
 * the pricing line authoritative, remove the narrower rows it supersedes, and
 * anchor the result after every loaded entry from that turn. This stays
 * linear in the loaded transcript and does not disturb incremental collection.
 */


function hasTurnUsageForEntry(
  entries: AppServerThreadEntry[],
  usageEntry: AppServerThreadActivityEntry
): boolean {
  const turnId = usageEntry.turn?.id;
  if (!turnId) {
    return false;
  }

  return entries.some(
    (entry) =>
      entry.type === "activity" &&
      entry.turn?.id === turnId &&
      tokenUsageActivityScope(entry) === "turn"
  );
}

function shouldSuppressLiveUsageEntry(
  session: ThreadSessionEntry,
  usageEntry: AppServerThreadActivityEntry
): boolean {
  const scope = tokenUsageActivityScope(usageEntry);
  if (scope !== "latest-request" && scope !== "total") {
    return false;
  }

  return (
    hasTurnUsageForEntry(session.optimisticEntries, usageEntry) ||
    hasTurnUsageForEntry(session.response?.replay.entries ?? [], usageEntry)
  );
}

function runningTurnUsageTextFromEntry(
  entry: AppServerThreadActivityEntry | undefined
): string | undefined {
  if (!entry || tokenUsageActivityScope(entry) !== "turn") {
    return undefined;
  }

  return entry.summary.replace(/^Turn usage:/, "Usage so far:");
}

function hasOptimisticTurnUsageForEntry(
  entry: AppServerThreadEntry,
  optimisticTurnUsageIds: ReadonlySet<string>
): boolean {
  return Boolean(entry.turn?.id && optimisticTurnUsageIds.has(entry.turn.id));
}

function preserveReviewMetadata(
  existingEntry: AppServerThreadEntry | undefined,
  replacementEntry: AppServerThreadEntry,
): AppServerThreadEntry {
  const existingSequence = readRendererSequence(existingEntry);
  const replacementSequence = readRendererSequence(replacementEntry);
  if (
    existingEntry?.type !== "review"
    || replacementEntry.type !== "review"
  ) {
    return typeof existingSequence === "number" && replacementSequence === undefined
      ? withRendererSequence(replacementEntry, existingSequence)
      : replacementEntry;
  }
  const context = replacementEntry.context ?? existingEntry.context;
  const reviewer = replacementEntry.reviewer ?? existingEntry.reviewer;
  const sequence = replacementSequence ?? existingSequence;
  if (
    context === replacementEntry.context
    && reviewer === replacementEntry.reviewer
    && sequence === replacementSequence
  ) {
    return replacementEntry;
  }

  const next: AppServerThreadReviewEntry = {
    ...replacementEntry,
    ...(context ? { context } : {}),
    ...(reviewer ? { reviewer } : {}),
  };
  return typeof sequence === "number" ? withRendererSequence(next, sequence) : next;
}

function mergeReplayActivityOverride(
  existingEntry: AppServerThreadEntry,
  optimisticEntry: AppServerThreadEntry,
): AppServerThreadEntry {
  if (existingEntry.type !== "activity" || optimisticEntry.type !== "activity") {
    return preserveReviewMetadata(existingEntry, optimisticEntry);
  }
  const isMonitorUsage: boolean = isMonitorUsageActivityEntry(existingEntry);
  if (
    existingEntry.tone
    || optimisticEntry.tone
    || optimisticEntry.hookPrompt
    || optimisticEntry.id.startsWith("live-")
    || optimisticEntry.id.startsWith("context-compaction-")
    || optimisticEntry.id.startsWith("acp-compaction:")
    || optimisticEntry.id.startsWith("acp-compact:")
    || optimisticEntry.id.startsWith("acp-notice:")
    || optimisticEntry.id.startsWith("notice:")
    || optimisticEntry.id.startsWith("turn-failed:")
    || isTokenUsageActivityEntry(existingEntry)
    || isMonitorUsage
  ) {
    return preserveReviewMetadata(existingEntry, optimisticEntry);
  }
  const mergedDetails = mergeCoalescedActivityDetails(
    existingEntry.details,
    optimisticEntry.details,
  );
  const sameDetailShapes =
    mergedDetails.length === existingEntry.details.length
    && mergedDetails.every((detail, index) => {
      const previous = existingEntry.details[index];
      return (
        previous !== undefined
        && detail.id === previous.id
        && detail.kind === previous.kind
        && detail.label === previous.label
      );
    });
  const sequence =
    readRendererSequence(optimisticEntry) ?? readRendererSequence(existingEntry);
  const createdAt = existingEntry.createdAt ?? optimisticEntry.createdAt;
  const turn = existingEntry.turn ?? optimisticEntry.turn;
  const next: AppServerThreadActivityEntry = {
    ...existingEntry,
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(turn ? { turn } : {}),
    summary: sameDetailShapes
      ? existingEntry.summary
      : summarizeLiveActivity(mergedDetails),
    ...summarizeActivityLifecycle(mergedDetails),
    details: mergedDetails,
  };
  return typeof sequence === "number" ? withRendererSequence(next, sequence) : next;
}

// The merge's placement scans count the rows they read, so the transcript
// merge work budget sees a rescan of the list, not only the merge's inputs.
function scanMergedForward(
  entries: readonly AppServerThreadEntry[],
  predicate: (entry: AppServerThreadEntry, index: number) => boolean,
): number {
  const found = entries.findIndex(predicate);
  transcriptMergeWork.rowReads += found === -1 ? entries.length : found + 1;
  return found;
}

function scanMergedBackward(
  entries: readonly AppServerThreadEntry[],
  predicate: (entry: AppServerThreadEntry, index: number) => boolean,
): number {
  const found = entries.findLastIndex(predicate);
  transcriptMergeWork.rowReads += found === -1 ? entries.length : entries.length - found;
  return found;
}

// Finding a turn's answer scans the list; count it as one full scan.
function countedCapAtTurnAnswer(
  entries: readonly AppServerThreadEntry[],
  row: AppServerThreadEntry,
  index: number,
): number {
  transcriptMergeWork.rowReads += entries.length;
  return capAtTurnAnswer(entries, row, index);
}

function mergeTranscriptEntries(
  responseEntries: AppServerThreadEntry[],
  optimisticEntries: AppServerThreadEntry[]
): AppServerThreadEntry[] {
  transcriptMergeWork.merges += 1;
  transcriptMergeWork.liveRowVisits += optimisticEntries.length;
  // Filtering the read, or anchoring it when nothing is live, reads each row.
  transcriptMergeWork.rowReads += responseEntries.length;
  if (optimisticEntries.length === 0) return anchorTurnUsageEntries(responseEntries);
  const optimisticTurnUsageIds = new Set(
    optimisticEntries
      .filter(
        (entry): entry is AppServerThreadActivityEntry =>
          entry.type === "activity" &&
          tokenUsageActivityScope(entry) === "turn" &&
          Boolean(entry.turn?.id)
      )
      .map((entry) => entry.turn?.id as string)
  );
  const merged = responseEntries.filter(
    (entry) => {
      const usageScope =
        entry.type === "activity" ? tokenUsageActivityScope(entry) : undefined;
      return !(
        (usageScope === "latest-request" || usageScope === "total") &&
        hasOptimisticTurnUsageForEntry(entry, optimisticTurnUsageIds)
      );
    }
  );
  let retainedPrefix = merged.length === responseEntries.length ? responseEntries.length : 0;
  const mergedEntryIds = new Set<string>();
  let mergedEntryIndexById = new Map<string, number>();
  const retainedReviews: AppServerThreadReviewEntry[] = [];
  let reviewIndexesByTurn = new Map<string | undefined, number[]>();
  const deferredTurnUsageEntries: AppServerThreadEntry[] = [];
  const deferredTurnUsageIndexById = new Map<string, number>();
  let indexMapsDirty = false;
  let greatestCreatedAt: number | undefined;
  let greatestCreatedAtByTurn = new Map<string, number>();
  let greatestSequenceByTurn = new Map<string, number>();
  let greatestSequence: number | undefined;
  let terminalTurnIds = new Set<string>();
  // Only the turn of the last row can take another row at the end. An unbound
  // user message is an ordering boundary too, even before its provider id lands.
  let mergedTurnIds = new Set<string>();
  let lastMergedTurnId: string | undefined;
  // Live rows of a turn usually arrive in sequence order, each placed before
  // a finished message that followed it. Every row of the turn that the last
  // placement scanned past had a sequence no greater than that row's, so a
  // row with a greater sequence resumes after it instead of rescanning the
  // turn: otherwise placing a long turn's rows is quadratic in its length.
  // Any insertion or replacement voids that proof; an append does not.
  let timedScanResume: { turnId: string; sequence: number; index: number } | undefined;
  const recordEntryMetadata = (
    entry: AppServerThreadEntry,
    entryId: string,
    atEnd: boolean,
  ): void => {
    mergedEntryIds.add(entryId);
    if (entry.turn?.id) {
      mergedTurnIds.add(entry.turn.id);
    }
    if (atEnd) {
      lastMergedTurnId = entry.turn?.id;
    }
    const createdAt = typeof entry.createdAt === "number"
      ? entry.createdAt
      : undefined;
    if (createdAt !== undefined) {
      greatestCreatedAt = Math.max(greatestCreatedAt ?? createdAt, createdAt);
      if (entry.turn?.id) {
        greatestCreatedAtByTurn.set(
          entry.turn.id,
          Math.max(
            greatestCreatedAtByTurn.get(entry.turn.id) ?? createdAt,
            createdAt,
          ),
        );
      }
    }
    if (entry.turn?.id && isTerminalTurnEntry(entry)) {
      terminalTurnIds.add(entry.turn.id);
    }
    const sequence = readRendererSequence(entry);
    if (typeof sequence === "number") {
      greatestSequence = Math.max(greatestSequence ?? sequence, sequence);
    }
    if (entry.turn?.id && typeof sequence === "number") {
      greatestSequenceByTurn.set(
        entry.turn.id,
        Math.max(
          greatestSequenceByTurn.get(entry.turn.id) ?? sequence,
          sequence,
        ),
      );
    }
  };
  const ensureIndexMaps = (): void => {
    if (!indexMapsDirty) {
      return;
    }
    mergedEntryIndexById = new Map();
    reviewIndexesByTurn = new Map();
    transcriptMergeWork.rowReads += merged.length;
    for (let index = 0; index < merged.length; index += 1) {
      const entry = merged[index]!;
      mergedEntryIndexById.set(entry.id, index);
      if (entry.type === "review") {
        const indexes = reviewIndexesByTurn.get(entry.turn?.id) ?? [];
        indexes.push(index);
        reviewIndexesByTurn.set(entry.turn?.id, indexes);
      }
    }
    indexMapsDirty = false;
  };
  const insertIndexedEntry = (index: number, entry: AppServerThreadEntry): void => {
    timedScanResume = undefined;
    retainedPrefix = Math.min(retainedPrefix, index);
    merged.splice(index, 0, entry);
    recordEntryMetadata(entry, entry.id, index === merged.length - 1);
    indexMapsDirty = true;
  };
  const appendIndexedEntry = (entry: AppServerThreadEntry): void => {
    const entryId = entry.id;
    if (!indexMapsDirty) {
      mergedEntryIndexById.set(entryId, merged.length);
      if (entry.type === "review") {
        const indexes = reviewIndexesByTurn.get(entry.turn?.id) ?? [];
        indexes.push(merged.length);
        reviewIndexesByTurn.set(entry.turn?.id, indexes);
      }
    }
    merged.push(entry);
    recordEntryMetadata(entry, entryId, true);
  };
  transcriptMergeWork.rowReads += merged.length;
  for (let index = 0; index < merged.length; index += 1) {
    const entry = merged[index]!;
    const entryId = entry.id;
    mergedEntryIndexById.set(entryId, index);
    if (entry.type === "review") {
      const indexes = reviewIndexesByTurn.get(entry.turn?.id) ?? [];
      indexes.push(index);
      reviewIndexesByTurn.set(entry.turn?.id, indexes);
    }
    recordEntryMetadata(entry, entryId, true);
  }

  for (const optimisticEntry of optimisticEntries) {
    const optimisticId = optimisticEntry.id;
    const deferredUsageIndex = deferredTurnUsageIndexById.get(optimisticId);
    if (deferredUsageIndex !== undefined) {
      deferredTurnUsageEntries[deferredUsageIndex] = preserveReviewMetadata(
        deferredTurnUsageEntries[deferredUsageIndex]!,
        optimisticEntry,
      );
      continue;
    }
    if (mergedEntryIds.has(optimisticId)) {
      ensureIndexMaps();
      const existingIndex = mergedEntryIndexById.get(optimisticId) ?? -1;
      if (existingIndex !== -1) {
        const replaced = mergeReplayActivityOverride(
          merged[existingIndex]!,
          optimisticEntry,
        );
        retainedPrefix = Math.min(retainedPrefix, existingIndex);
        merged[existingIndex] = replaced;
        timedScanResume = undefined;
        recordEntryMetadata(replaced, replaced.id, existingIndex === merged.length - 1);
        continue;
      }
    }

    if (optimisticEntry.type === "review") {
      ensureIndexMaps();
      const candidateIndexes = optimisticEntry.turn?.id
        ? [...(reviewIndexesByTurn.get(optimisticEntry.turn.id) ?? []),
            ...(reviewIndexesByTurn.get(undefined) ?? [])]
        : [...reviewIndexesByTurn.values()].flat();
      transcriptMergeWork.rowReads += candidateIndexes.length;
      const matchingReviewIndex = candidateIndexes.find((index) => {
        const entry = merged[index]!;
        return entry.type === "review" && reviewEntriesMatch(entry, optimisticEntry);
      }) ?? -1;
      if (matchingReviewIndex !== -1) {
        const replaced = preserveReviewMetadata(
          merged[matchingReviewIndex]!,
          optimisticEntry,
        );
        retainedPrefix = Math.min(retainedPrefix, matchingReviewIndex);
        merged[matchingReviewIndex] = replaced;
        timedScanResume = undefined;
        recordEntryMetadata(replaced, replaced.id, matchingReviewIndex === merged.length - 1);
        indexMapsDirty = true;
        continue;
      }
      const retainedIndex = retainedReviews.findIndex(
        (entry) => entry.id === optimisticId || reviewEntriesMatch(entry, optimisticEntry),
      );
      if (retainedIndex !== -1) {
        retainedReviews[retainedIndex] = preserveReviewMetadata(
          retainedReviews[retainedIndex]!,
          optimisticEntry,
        ) as AppServerThreadReviewEntry;
        continue;
      }
      // Keep live review receipt order in a separate stream without adding it
      // to `merged`, so omitted cards never claim `lastMergedTurnId` and pull
      // other rows of an earlier turn below later turns.
      retainedReviews.push(optimisticEntry);
      continue;
    }

    const optimisticTurnId = optimisticEntry.turn?.id;
    const optimisticCreatedAt =
      typeof optimisticEntry.createdAt === "number"
        ? optimisticEntry.createdAt
        : undefined;
    const optimisticSequence = readRendererSequence(optimisticEntry);
    // A live row whose turn has no row here cannot be placed inside its turn.
    // Renderer sequences come from one session counter, so a row observed
    // after it, in another turn, bounds where it goes. Timestamps cannot: a
    // compaction can leave a finished turn's tools live while the next send
    // is promoted, and the two can carry the same stamp.
    const laterObservedIndex =
      (!optimisticTurnId || !mergedTurnIds.has(optimisticTurnId))
      && typeof optimisticSequence === "number"
      // Nothing newer is merged in the common case: a live row of the
      // turn in progress. Skip the scan then.
      && (greatestSequence ?? -Infinity) > optimisticSequence
      && !isTokenUsageActivityEntry(optimisticEntry)
      && !isMonitorUsageActivityEntry(optimisticEntry)
        ? scanMergedForward(merged, (entry) =>
            (readRendererSequence(entry) ?? -Infinity) > optimisticSequence)
        : -1;
    if (laterObservedIndex !== -1) {
      insertIndexedEntry(laterObservedIndex, optimisticEntry);
      continue;
    }
    const canAppendInKnownOrder =
      !isTokenUsageActivityEntry(optimisticEntry)
      && !isMonitorUsageActivityEntry(optimisticEntry)
      && (optimisticTurnId
        ? (
            optimisticCreatedAt === undefined
            || (greatestCreatedAtByTurn.get(optimisticTurnId) ?? -Infinity)
              <= optimisticCreatedAt
          )
          && (
            optimisticSequence === undefined
            || (greatestSequenceByTurn.get(optimisticTurnId) ?? -Infinity)
              <= optimisticSequence
          )
          && (
            isTerminalTurnEntry(optimisticEntry)
            || !terminalTurnIds.has(optimisticTurnId)
          )
          // A later turn already follows this one. Appending would put the
          // row, and the turn's total that follows its last row, below it.
          && (
            !mergedTurnIds.has(optimisticTurnId)
            || lastMergedTurnId === optimisticTurnId
          )
          // An untimed/unsequenced completed turn whose timestamp precedes
          // rows already in `merged` belongs above them via globalTimedIndex,
          // not appended after later turns.
          && !(
            !mergedTurnIds.has(optimisticTurnId)
            && optimisticSequence === undefined
            && typeof optimisticCreatedAt === "number"
            && typeof greatestCreatedAt === "number"
            && optimisticCreatedAt < greatestCreatedAt
            && isCompletedTurnMetadata(optimisticEntry.turn)
          )
        : (
            optimisticSequence === undefined
            || (greatestSequence ?? -Infinity) <= optimisticSequence
          )
          && (
            optimisticCreatedAt === undefined
            || (greatestCreatedAt ?? -Infinity) <= optimisticCreatedAt
          ));
    if (canAppendInKnownOrder) {
      appendIndexedEntry(optimisticEntry);
      continue;
    }
    if (isTokenUsageActivityEntry(optimisticEntry) && optimisticTurnId) {
      // Turn-scoped usage totals are anchored at the end of their turn by
      // anchorTurnUsageEntries() in one linear pass below. Deferring them
      // avoids O(N * M) findLastIndex + splice + index rebuilds per delta.
      if (
        turnUsageEntryTurnId(optimisticEntry) !== undefined
        && mergedTurnIds.has(optimisticTurnId)
      ) {
        deferredTurnUsageIndexById.set(
          optimisticEntry.id,
          deferredTurnUsageEntries.length,
        );
        deferredTurnUsageEntries.push(optimisticEntry);
        continue;
      }
      const sameTurnIndex = mergedTurnIds.has(optimisticTurnId)
        ? scanMergedBackward(merged, (entry) => entry.turn?.id === optimisticTurnId)
        : -1;
      if (sameTurnIndex !== -1) {
        insertIndexedEntry(sameTurnIndex + 1, optimisticEntry);
        continue;
      }

      const usageTimedIndex =
        typeof optimisticCreatedAt === "number"
          ? scanMergedForward(merged, (entry) => {
              const entryCreatedAt =
                typeof entry.createdAt === "number" ? entry.createdAt : undefined;
              return (
                typeof entryCreatedAt === "number" &&
                entryCreatedAt > optimisticCreatedAt
              );
            })
          : -1;
      if (usageTimedIndex !== -1) {
        insertIndexedEntry(usageTimedIndex, optimisticEntry);
        continue;
      }
    }

    if (isMonitorUsageActivityEntry(optimisticEntry)) {
      const usageTimedIndex =
        typeof optimisticCreatedAt === "number"
          ? scanMergedForward(merged, (entry) => {
              const entryCreatedAt =
                typeof entry.createdAt === "number" ? entry.createdAt : undefined;
              return (
                typeof entryCreatedAt === "number" &&
                entryCreatedAt > optimisticCreatedAt
              );
            })
          : -1;
      if (usageTimedIndex !== -1) {
        insertIndexedEntry(usageTimedIndex, optimisticEntry);
        continue;
      }
    }

    let timedIndex = -1;
    let timedScanResumable = typeof optimisticSequence === "number";
    if (
      optimisticTurnId &&
      !isTokenUsageActivityEntry(optimisticEntry) &&
      (typeof optimisticCreatedAt === "number" || typeof optimisticSequence === "number")
    ) {
      const resumeAt = timedScanResume
        && timedScanResume.turnId === optimisticTurnId
        && typeof optimisticSequence === "number"
        && optimisticSequence >= timedScanResume.sequence
        ? timedScanResume.index + 1
        : 0;
      for (let index = resumeAt; index < merged.length; index += 1) {
        transcriptMergeWork.rowReads += 1;
        const entry = merged[index]!;
        if (entry.turn?.id !== optimisticTurnId) {
          continue;
        }
        const entrySequence = readRendererSequence(entry);
        if (
          typeof entrySequence === "number" &&
          typeof optimisticSequence === "number"
        ) {
          // Completion can restamp an earlier message, or omit createdAt.
          // The live sequence is the authoritative record of observed order.
          if (entrySequence > optimisticSequence) {
            timedIndex = index;
            break;
          }
          continue;
        }
        // A timestamp comparison says nothing about a later row's sequence.
        timedScanResumable = false;
        const entryCreatedAt =
          typeof entry.createdAt === "number" ? entry.createdAt : undefined;
        if (
          typeof entryCreatedAt === "number" &&
          typeof optimisticCreatedAt === "number" &&
          entryCreatedAt > optimisticCreatedAt
        ) {
          timedIndex = index;
          break;
        }
      }
    }
    // A finished turn's work goes above its answer, however late its stamp.
    // Only a turn with a terminal entry can have an answer to scan for.
    const placedIndex =
      optimisticTurnId && terminalTurnIds.has(optimisticTurnId)
        ? countedCapAtTurnAnswer(merged, optimisticEntry, timedIndex)
        : timedIndex;

    if (placedIndex !== -1) {
      insertIndexedEntry(placedIndex, optimisticEntry);
      if (placedIndex === timedIndex && timedScanResumable) {
        timedScanResume = {
          turnId: optimisticTurnId!,
          sequence: optimisticSequence!,
          index: placedIndex,
        };
      }
      continue;
    }

    const globalTimedIndex =
      (!optimisticTurnId
        || (!mergedTurnIds.has(optimisticTurnId)
          && optimisticSequence === undefined
          && isCompletedTurnMetadata(optimisticEntry.turn)))
      && typeof optimisticCreatedAt === "number"
        ? scanMergedForward(merged, (entry) => {
            const entrySequence = readRendererSequence(entry);
            if (
              typeof entrySequence === "number"
              && typeof optimisticSequence === "number"
            ) {
              return entrySequence > optimisticSequence;
            }
            const entryCreatedAt =
              typeof entry.createdAt === "number" ? entry.createdAt : undefined;
            return (
              typeof entryCreatedAt === "number" &&
              entryCreatedAt > optimisticCreatedAt
            );
          })
        : -1;
    if (globalTimedIndex !== -1) {
      insertIndexedEntry(globalTimedIndex, optimisticEntry);
      continue;
    }

    const terminalIndex =
      optimisticTurnId && !isTerminalTurnEntry(optimisticEntry)
        ? scanMergedForward(merged, 
            (entry) => {
              if (entry.turn?.id !== optimisticTurnId || !isTerminalTurnEntry(entry)) {
                return false;
              }
              const entrySequence = readRendererSequence(entry);
              if (
                typeof entrySequence === "number"
                && typeof optimisticSequence === "number"
                && optimisticSequence > entrySequence
              ) {
                return false;
              }

              const entryCreatedAt =
                typeof entry.createdAt === "number" ? entry.createdAt : undefined;
              return (
                typeof optimisticCreatedAt !== "number" ||
                typeof entryCreatedAt !== "number"
              );
            }
          )
        : -1;

    if (terminalIndex !== -1) {
      insertIndexedEntry(terminalIndex, optimisticEntry);
      continue;
    }

    // The timestamps could not place a row whose turn is on this page, but
    // something later follows that turn. Appending would put the turn's work
    // below every later turn: Codex stamps a final message with its
    // second-truncated completion, so a live row received a few hundred
    // milliseconds later reads as newer than its own turn's answer. Keep the
    // row inside its turn: work before the turn's first terminal entry
    // (unless live sequence proves this work came after it, as in multi-final
    // ACP turns), anything else after the turn's last entry.
    const lastTurnIndex = optimisticTurnId && mergedTurnIds.has(optimisticTurnId)
      ? scanMergedBackward(merged, (entry) => entry.turn?.id === optimisticTurnId)
      : -1;
    if (lastTurnIndex !== -1 && lastTurnIndex < merged.length - 1) {
      const firstTerminalIndex = isTerminalTurnEntry(optimisticEntry)
        ? -1
        : scanMergedForward(merged, (entry, index) => {
            if (
              index > lastTurnIndex
              || entry.turn?.id !== optimisticTurnId
              || !isTerminalTurnEntry(entry)
            ) {
              return false;
            }
            const entrySequence = readRendererSequence(entry);
            return !(
              typeof entrySequence === "number"
              && typeof optimisticSequence === "number"
              && optimisticSequence > entrySequence
            );
          });
      insertIndexedEntry(
        firstTerminalIndex !== -1 ? firstTerminalIndex : lastTurnIndex + 1,
        optimisticEntry,
      );
      continue;
    }

    appendIndexedEntry(optimisticEntry);
  }

  if (deferredTurnUsageEntries.length > 0) {
    merged.push(...deferredTurnUsageEntries);
  }
  // Anchoring usage rows, or reconciling retained reviews, reads each row.
  transcriptMergeWork.rowReads += merged.length;

  // The tiers above place rows by timestamp and arrival order, which put a
  // turn total wherever its clock happened to land. A total's place is the
  // end of its own turn, so every merged list ends there.
  if (retainedReviews.length === 0) {
    const anchored = anchorTurnUsageEntries(merged);
    return retainedPrefix > 0 && anchored === merged
      ? recordTranscriptPrefix(responseEntries, merged, retainedPrefix)
      : anchored;
  }
  return reconcileRetainedTranscriptTail(merged, retainedReviews, new Map());
}

function mergeTranscriptMessages(
  responseMessages: AppServerThreadMessage[],
  optimisticMessages: AppServerThreadMessage[]
): AppServerThreadMessage[] {
  const merged = [...responseMessages];
  const mergedMessageIndexById = new Map(
    merged.map((message, index) => [message.id, index] as const)
  );
  let greatestCreatedAt = merged.reduce<number | undefined>(
    (greatest, message) => typeof message.createdAt === "number"
      ? Math.max(greatest ?? message.createdAt, message.createdAt)
      : greatest,
    undefined,
  );

  for (const optimisticMessage of optimisticMessages) {
    const existingIndex =
      mergedMessageIndexById.get(optimisticMessage.id) ?? -1;
    if (existingIndex !== -1) {
      merged[existingIndex] = optimisticMessage;
      if (typeof optimisticMessage.createdAt === "number") {
        greatestCreatedAt = Math.max(
          greatestCreatedAt ?? optimisticMessage.createdAt,
          optimisticMessage.createdAt,
        );
      }
      continue;
    }

    const optimisticCreatedAt =
      typeof optimisticMessage.createdAt === "number"
        ? optimisticMessage.createdAt
        : undefined;
    if (
      optimisticCreatedAt === undefined
      || (greatestCreatedAt ?? -Infinity) <= optimisticCreatedAt
    ) {
      mergedMessageIndexById.set(optimisticMessage.id, merged.length);
      merged.push(optimisticMessage);
      if (optimisticCreatedAt !== undefined) {
        greatestCreatedAt = Math.max(
          greatestCreatedAt ?? optimisticCreatedAt,
          optimisticCreatedAt,
        );
      }
      continue;
    }
    const timedIndex =
      typeof optimisticCreatedAt === "number"
        ? merged.findIndex((message) => {
            const messageCreatedAt =
              typeof message.createdAt === "number" ? message.createdAt : undefined;
            return (
              typeof messageCreatedAt === "number" &&
              messageCreatedAt > optimisticCreatedAt
            );
          })
        : -1;
    if (timedIndex !== -1) {
      merged.splice(timedIndex, 0, optimisticMessage);
      for (let index = timedIndex; index < merged.length; index += 1) {
        mergedMessageIndexById.set(merged[index]!.id, index);
      }
      continue;
    }

    mergedMessageIndexById.set(optimisticMessage.id, merged.length);
    merged.push(optimisticMessage);
  }

  return merged;
}

function transcriptTurnIds(entries: AppServerThreadEntry[]): Set<string> {
  return new Set(entries.flatMap((entry) => entry.turn?.id ? [entry.turn.id] : []));
}

// A tail row can outlive the newest pages as a row seen only on the live
// stream, under its optimistic/live id or its provider id (for example, a
// prompt whose sibling tool row was pruned while a newer page settled). When
// an older page returns that turn, keeping the row in `tail` while the older
// page inserts the rest of the turn into `loadedHistory` splits and inverts
// the turn across the history/tail boundary. Retire covered non-provider-page
// prefix rows from `tail` so the older page keeps the whole turn intact in
// `loadedHistory`; adopt ids in place only for matched rows after a provider
// turn.
function adoptOlderPageIdentities(
  tail: AppServerReadThreadResponse,
  page: AppServerReadThreadResponse,
  providerPageTurnIds: ReadonlySet<string> | undefined,
  hasLoadedHistory: boolean,
): AppServerReadThreadResponse {
  const tailIds = new Set(tail.replay.entries.map((entry) => entry.id));
  const pageIds = new Set(page.replay.entries.map((entry) => entry.id));
  // Only rows no provider page delivered can carry a non-provider id. Rows of
  // provider turns keep their ids: two of them may repeat the same text. A
  // sent message is bound to its turn by the send, not by turn metadata.
  // A send never bound to its turn has no turn to match, only its text, and
  // an older turn may repeat that text. Its turn began after every turn shown
  // above it and before the provider turns below it. So it can be on an older
  // page only while no provider row or history page precedes it, and then
  // only as the newest turn of the first older page.
  const firstProviderRow = tail.replay.entries.findIndex((entry) => {
    const turnId = transcriptEntryTurnId(entry);
    return turnId !== undefined && providerPageTurnIds?.has(turnId) === true;
  });
  const isBeforeProviderPage = (index: number) =>
    firstProviderRow !== -1 && index < firstProviderRow;
  const newestPageTurnId = page.replay.entries.findLast((entry) => entry.turn?.id)?.turn?.id;
  const retiredPrefixEntries = new Set<AppServerThreadEntry>();
  const candidates: AppServerThreadEntry[] = [];
  const candidatesBySentTurnId = new Map<string, AppServerThreadMessageEntry[]>();
  tail.replay.entries.forEach((entry, index) => {
    const turnId = transcriptEntryTurnId(entry);
    const isProviderPageRow =
      turnId !== undefined && providerPageTurnIds?.has(turnId) === true;
    if (pageIds.has(entry.id)) {
      if (turnId !== undefined && !isProviderPageRow && isBeforeProviderPage(index)) {
        retiredPrefixEntries.add(entry);
      }
      return;
    }
    // A send not yet bound to its turn has no turn at all, but its
    // optimistic id already says no provider page delivered it.
    const isEligibleCandidate = turnId === undefined
      ? entry.id.startsWith("optimistic-") && !hasLoadedHistory && index < firstProviderRow
      : !isProviderPageRow;
    if (!isEligibleCandidate) {
      return;
    }
    candidates.push(entry);
    if (entry.type === "message") {
      const sentTurnId = readSentTurnId(entry);
      if (sentTurnId) {
        const list = candidatesBySentTurnId.get(sentTurnId);
        if (list) {
          list.push(entry);
        } else {
          candidatesBySentTurnId.set(sentTurnId, [entry]);
        }
      }
    }
  });
  const matched = new Set<AppServerThreadEntry>();
  const pageEntryByTailEntry = new Map<AppServerThreadEntry, AppServerThreadEntry>();
  if (candidates.length > 0) {
    const matchIndex = createLogicalTranscriptMatchIndex(candidates);
    for (const pageEntry of page.replay.entries) {
      if (tailIds.has(pageEntry.id) || !pageEntry.turn?.id) {
        continue;
      }
      // The send's turn, not its text, identifies a sent message: the send
      // path may rewrite the text before the owner records it.
      const sentEcho = pageEntry.type === "message"
        ? candidatesBySentTurnId.get(pageEntry.turn.id)?.find((candidate) =>
            !matched.has(candidate)
            && messageEchoesSentTurn(pageEntry, candidate))
        : undefined;
      const tailEntry = sentEcho ?? findUniqueLogicalTranscriptRefreshMatch(pageEntry, matchIndex, matched);
      if (
        tailEntry
        && (transcriptEntryTurnId(tailEntry) !== undefined || pageEntry.turn.id === newestPageTurnId)
      ) {
        matched.add(tailEntry);
        pageEntryByTailEntry.set(tailEntry, pageEntry);
      }
    }
  }
  if (retiredPrefixEntries.size === 0 && pageEntryByTailEntry.size === 0) {
    return tail;
  }
  // Retire covered non-provider prefix rows into the older page so turns on
  // `page` stay contiguous in `loadedHistory`; keep live sequence only for
  // matched rows that remain in `tail` after a provider turn.
  const entries: AppServerThreadEntry[] = [];
  tail.replay.entries.forEach((entry, index) => {
    if (retiredPrefixEntries.has(entry)) {
      return;
    }
    const pageEntry = pageEntryByTailEntry.get(entry);
    if (!pageEntry) {
      entries.push(entry);
      return;
    }
    if (isBeforeProviderPage(index)) {
      return;
    }
    const sequence = readRendererSequence(entry);
    entries.push(
      sequence === undefined ? pageEntry : withRendererSequence(pageEntry, sequence),
    );
  });
  return {
    ...tail,
    replay: {
      ...tail.replay,
      entries,
      messages: transcriptMessagesForEntries(entries, page.replay.messages, tail.replay.messages),
    },
  };
}

function reconcileCorrespondenceSnapshot(
  response: AppServerReadThreadResponse,
  retained: AppServerReadThreadResponse | undefined,
): AppServerReadThreadResponse {
  if (!retained) return response;
  const latest = new Map<string, AppServerThreadMessage>();
  for (const entry of retained.replay.entries) {
    if (entry.type === "message" && isCorrespondenceMessage(entry)) latest.set(entry.id, entry);
  }
  if (!latest.size) return response;

  let changed = false;
  const revise = <Message extends AppServerThreadMessage>(message: Message): Message => {
    const incoming = latest.get(message.id);
    const revised = incoming ? applyCorrespondenceRevision(message, incoming) : message;
    changed ||= revised !== message;
    return revised;
  };
  const entries = response.replay.entries.map((entry) => entry.type === "message" ? revise(entry) : entry);
  const messages = response.replay.messages.map(revise);
  return changed ? {
    ...response,
    replay: { ...response.replay, entries, messages },
  } : response;
}

function preserveRetainedTranscriptTail(
  response: AppServerReadThreadResponse,
  retainedResponse: AppServerReadThreadResponse | undefined,
  hasLoadedHistory: boolean,
  preservesLiveRows = false,
): AppServerReadThreadResponse {
  if (
    !retainedResponse
    || (!preservesLiveRows
      && (!hasLoadedHistory || !response.replay.pagination.supportsPagination))
  ) {
    return response;
  }

  // A refresh can lag the live stream. Replace only exact or uniquely
  // equivalent retained entries; keep anything the refresh omitted.
  // Stable IDs take the indexed linear path; only entries whose server IDs
  // changed need the bounded logical-match fallback. Loaded history pages do
  // not participate, so pagination depth cannot amplify either path.
  // A retained live tool bucket can be acknowledged across multiple independent
  // replay entries (for example, a file edit and a command execution). Filter
  // out any details the fresh response already owns before reconciling.
  const freshDetailOwners = indexDetailOwners(response.replay.entries);
  const retainedEntries = retainedResponse.replay.entries.flatMap((entry) => {
    if (entry.type !== "activity" || !entry.id.startsWith("live-tools-")) {
      return [entry];
    }
    const remaining = retainUnreplayedLiveToolDetails(entry, freshDetailOwners);
    return remaining ? [remaining] : [];
  });
  const matchedRetainedEntries = new Set<AppServerThreadEntry>();
  const retainedEntriesById = new Map<string, AppServerThreadEntry[]>();
  const retainedEntryIndexById = new Map<string, number>();
  for (const retainedEntry of retainedEntries) {
    const retainedEntryId = retainedEntry.id;
    const entriesForId = retainedEntriesById.get(retainedEntryId);
    if (entriesForId) {
      entriesForId.push(retainedEntry);
    } else {
      retainedEntriesById.set(retainedEntryId, [retainedEntry]);
    }
  }
  let retainedLogicalMatchIndex: LogicalTranscriptMatchIndex | undefined;
  const freshEntryByRetainedEntry = new Map<
    AppServerThreadEntry,
    AppServerThreadEntry
  >();
  for (const freshEntry of response.replay.entries) {
    const exactCandidates = retainedEntriesById.get(freshEntry.id);
    let exactCandidateIndex = retainedEntryIndexById.get(freshEntry.id) ?? 0;
    let retainedMatch = exactCandidates?.[exactCandidateIndex];
    while (retainedMatch && matchedRetainedEntries.has(retainedMatch)) {
      exactCandidateIndex += 1;
      retainedMatch = exactCandidates?.[exactCandidateIndex];
    }
    if (retainedMatch) {
      retainedEntryIndexById.set(freshEntry.id, exactCandidateIndex + 1);
    }
    if (!retainedMatch) {
      retainedLogicalMatchIndex ??= createLogicalTranscriptMatchIndex(retainedEntries);
      retainedMatch = findUniqueLogicalTranscriptRefreshMatch(
        freshEntry,
        retainedLogicalMatchIndex,
        matchedRetainedEntries,
      );
    }
    if (retainedMatch) {
      matchedRetainedEntries.add(retainedMatch);
      freshEntryByRetainedEntry.set(retainedMatch, freshEntry);
    }
  }
  const entries = reconcileRetainedTranscriptTail(
    response.replay.entries,
    retainedEntries,
    freshEntryByRetainedEntry,
  );
  return {
    ...response,
    replay: {
      ...response.replay,
      entries,
      messages: transcriptMessagesForEntries(entries, retainedResponse.replay.messages, response.replay.messages),
    },
  };
}

function retainSettledTranscriptPrefix(
  response: AppServerReadThreadResponse,
  history: LoadedTranscriptHistory | undefined,
  index: TranscriptHistoryIndex,
  usage: AppServerThreadActivityEntry[],
  optimisticEntries: readonly AppServerThreadEntry[] = [],
  completingTurnId?: string,
) {
  const { entries, messages } = response.replay;
  if (entries.length <= 2 * WARM_TAIL_ROWS) return undefined;
  // Leave a viewport's worth of recent rows and never split a turn. A large
  // run may occupy the working tail until later turns supply a boundary.
  const target = entries.length - WARM_TAIL_ROWS;
  const recentTurns = new Set(entries.slice(target).map((row) => row.turn?.id).filter(Boolean));
  const firstOpen = entries.findIndex((row, position) => position >= target
    || (row.turn?.id && (recentTurns.has(row.turn.id) || row.turn.status === "in_progress"))
    || isPendingEntryId(row.id));
  if (firstOpen <= 0) return undefined;
  const settled = entries.slice(0, firstOpen);
  const tail = entries.slice(firstOpen);
  const settledTurns = transcriptTurnIds(settled);
  const tailTurns = transcriptTurnIds(tail);
  let firstTailSequence: number | undefined;
  let firstTailCreatedAt: number | undefined;
  for (const row of tail) {
    const seq = readRendererSequence(row);
    if (typeof seq === "number") {
      firstTailSequence = firstTailSequence === undefined ? seq : Math.min(firstTailSequence, seq);
    }
    if (typeof row.createdAt === "number") {
      firstTailCreatedAt = firstTailCreatedAt === undefined
        ? row.createdAt
        : Math.min(firstTailCreatedAt, row.createdAt);
    }
  }
  const shouldRetireOptimistic = (entry: AppServerThreadEntry): boolean => {
    if (isPendingEntryId(entry.id)) {
      return false;
    }
    const turnId = entry.turn?.id;
    if (turnId !== undefined) {
      if (settledTurns.has(turnId)) {
        return true;
      }
      if (tailTurns.has(turnId) || turnId === completingTurnId) {
        return false;
      }
      return isCompletedTurnMetadata(entry.turn);
    }
    const entrySequence = readRendererSequence(entry);
    if (typeof entrySequence === "number" && firstTailSequence !== undefined) {
      return entrySequence < firstTailSequence;
    }
    return (
      typeof entry.createdAt === "number"
      && firstTailCreatedAt !== undefined
      && entry.createdAt < firstTailCreatedAt
    );
  };
  const retiredOptimistic = optimisticEntries.filter(shouldRetireOptimistic);
  const settledWithLive = retiredOptimistic.length > 0
    ? mergeTranscriptEntries(settled, retiredOptimistic)
    : settled;
  const settledIds = new Set(settled.map((entry) => entry.id));
  for (const entry of retiredOptimistic) {
    settledIds.add(entry.id);
  }
  return {
    history: appendTranscriptHistoryPage({
      history, index, tailEntries: tail,
      page: { ...response, replay: { ...response.replay, entries: applyThreadUsageDisplay(settledWithLive, usage), messages } },
    }),
    response: {
      ...response,
      replay: { ...response.replay, entries: tail, messages: transcriptMessagesForEntries(tail, messages, []) },
    },
    settledIds,
    settledTurns,
    tailTurns,
  };
}

function reconcileRetainedTranscriptTail(
  freshEntries: AppServerThreadEntry[],
  retainedEntries: AppServerThreadEntry[],
  freshEntryByRetainedEntry: ReadonlyMap<
    AppServerThreadEntry,
    AppServerThreadEntry
  >,
): AppServerThreadEntry[] {
  const retainedEntriesBeforeFresh = new Map<
    AppServerThreadEntry,
    AppServerThreadEntry[]
  >();
  let pendingRetainedEntries: AppServerThreadEntry[] = [];
  let lastMatchedFreshEntry: AppServerThreadEntry | undefined;
  const freshTurnIds = new Set(freshEntries.flatMap((entry) => entry.turn?.id ? [entry.turn.id] : []));
  const freshIndexByEntry = new Map(freshEntries.map((entry, index) => [entry, index] as const));
  // Unmatched retained rows go above the next matched row, but not below a
  // fresh row the live stream observed after them. A send whose echo was
  // missed belongs above a tool-only turn that started after it, though the
  // tool row was never in the retained tail to say so.
  const attachBeforeFresh = (rows: AppServerThreadEntry[], target: AppServerThreadEntry) => {
    const targetIndex = freshIndexByEntry.get(target) ?? 0;
    let floor = Math.min(
      lastMatchedFreshEntry ? (freshIndexByEntry.get(lastMatchedFreshEntry) ?? -1) + 1 : 0,
      targetIndex,
    );
    // Each row resumes the scan where the previous row was placed, so one
    // call walks the span between matches once, not once per row.
    for (const row of rows) {
      const sequence = readRendererSequence(row);
      let at = targetIndex;
      if (sequence !== undefined) {
        for (let index = floor; index < targetIndex; index += 1) {
          const freshSequence = readRendererSequence(freshEntries[index]);
          if (freshSequence !== undefined && freshSequence > sequence) {
            at = index;
            break;
          }
        }
      }
      floor = at;
      const anchor = freshEntries[at]!;
      const anchored = retainedEntriesBeforeFresh.get(anchor);
      if (anchored) {
        anchored.push(row);
      } else {
        retainedEntriesBeforeFresh.set(anchor, [row]);
      }
    }
  };

  for (const retainedEntry of retainedEntries) {
    const freshEntry = freshEntryByRetainedEntry.get(retainedEntry);
    if (!freshEntry) {
      pendingRetainedEntries.push(retainedEntry);
      continue;
    }

    if (pendingRetainedEntries.length > 0 && !lastMatchedFreshEntry && freshEntries[0]) {
      // The newest window can advance past whole retained turns while an
      // older page is in flight. Keep that prefix above the new window,
      // rather than immediately above a later matching turn inside it.
      const firstSharedTurn = pendingRetainedEntries.findIndex((entry) =>
        !entry.turn?.id || freshTurnIds.has(entry.turn.id));
      const prefixLength = firstSharedTurn === -1 ? pendingRetainedEntries.length : firstSharedTurn;
      if (prefixLength > 0) {
        retainedEntriesBeforeFresh.set(freshEntries[0], pendingRetainedEntries.slice(0, prefixLength));
        pendingRetainedEntries = pendingRetainedEntries.slice(prefixLength);
      }
    }
    if (pendingRetainedEntries.length > 0) {
      attachBeforeFresh(pendingRetainedEntries, freshEntry);
      pendingRetainedEntries = [];
    }
    lastMatchedFreshEntry = freshEntry;
  }

  const entries: AppServerThreadEntry[] = [];
  let trailingInsertionFloor = 0;
  for (const freshEntry of freshEntries) {
    entries.push(...(retainedEntriesBeforeFresh.get(freshEntry) ?? []));
    entries.push(freshEntry);
    if (freshEntry === lastMatchedFreshEntry) {
      trailingInsertionFloor = entries.length;
    }
  }

  if (pendingRetainedEntries.length === 0) {
    return anchorTurnUsageEntries(entries);
  }

  // A retained row with no time cannot be placed by time. When its turn is on
  // the page, its place is inside that turn. Left to the suffix merge below,
  // it went to the very end, below every later turn, and its turn's total
  // followed it there.
  const turnIdsOnPage = new Set<string>();
  const answerByTurnId = new Map<string, AppServerThreadEntry>();
  for (const entry of entries) {
    const turnId = entry.turn?.id;
    if (turnId) {
      turnIdsOnPage.add(turnId);
      if (isTurnAnswer(entry, turnId)) {
        answerByTurnId.set(turnId, entry);
      }
    }
  }
  // A finished turn's work, timed or not, goes above that turn's answer.
  const aboveAnswerByTurn = new Map<string, AppServerThreadEntry[]>();
  const untimedRetainedByTurn = new Map<string, AppServerThreadEntry[]>();
  pendingRetainedEntries = pendingRetainedEntries.filter((entry) => {
    const turnId = entry.turn?.id;
    if (!turnId || !turnIdsOnPage.has(turnId)) {
      return true;
    }
    const answer = answerByTurnId.get(turnId);
    const rowsByTurn =
      answer && lateWorkBelongsAboveAnswer(entry, answer)
        ? aboveAnswerByTurn
        : typeof transcriptRefreshOrderTimestamp(entry) !== "number"
          ? untimedRetainedByTurn
          : undefined;
    if (!rowsByTurn) {
      return true;
    }
    const rows = rowsByTurn.get(turnId);
    if (rows) {
      rows.push(entry);
    } else {
      rowsByTurn.set(turnId, [entry]);
    }
    return false;
  });

  // The anchor places the untimed rows at the end of their turns, ahead of
  // each turn's total, and every total at the end of its turn.
  return anchorTurnUsageEntries(
    insertRowsAboveTurnAnswers(
      mergeRetainedTranscriptSuffix(
        entries,
        trailingInsertionFloor,
        pendingRetainedEntries,
      ),
      aboveAnswerByTurn,
    ),
    untimedRetainedByTurn,
  );
}

function mergeRetainedTranscriptSuffix(
  entries: AppServerThreadEntry[],
  trailingInsertionFloor: number,
  pendingRetainedEntries: AppServerThreadEntry[],
): AppServerThreadEntry[] {
  if (pendingRetainedEntries.length === 0) {
    return entries;
  }

  // A bounded newest-page refresh advances naturally as later turns arrive.
  // Entries that fell off its front are older history, not missing live tail,
  // and must remain ahead of the newer page. Entries after the last retained
  // anchor can still be genuinely newer live work omitted by a lagging read.
  // Merge the two ordered suffixes in one forward pass; an unknown retained
  // timestamp conservatively keeps that entry and the remainder at the end.
  const mergedSuffix: AppServerThreadEntry[] = [];
  const freshSuffix = entries.slice(trailingInsertionFloor);
  let freshIndex = 0;
  let retainedIndex = 0;
  while (retainedIndex < pendingRetainedEntries.length) {
    const retainedEntry = pendingRetainedEntries[retainedIndex]!;
    const retainedTimestamp = transcriptRefreshOrderTimestamp(retainedEntry);
    if (typeof retainedTimestamp !== "number") {
      mergedSuffix.push(
        ...freshSuffix.slice(freshIndex),
        ...pendingRetainedEntries.slice(retainedIndex),
      );
      return [
        ...entries.slice(0, trailingInsertionFloor),
        ...mergedSuffix,
      ];
    }

    const retainedSequence = readRendererSequence(retainedEntry);
    while (freshIndex < freshSuffix.length) {
      const freshEntry = freshSuffix[freshIndex]!;
      // Two rows the renderer observed live keep that order. Stamps tie at a
      // second's resolution, and a tie put a lagging page above older turns.
      const freshSequence = readRendererSequence(freshEntry);
      if (typeof freshSequence === "number" && typeof retainedSequence === "number") {
        if (freshSequence > retainedSequence) {
          break;
        }
        mergedSuffix.push(freshEntry);
        freshIndex += 1;
        continue;
      }
      // Within one review turn, the review start card always precedes the result.
      if (
        freshEntry.type === "review"
        && retainedEntry.type === "review"
        && freshEntry.turn?.id
        && freshEntry.turn.id === retainedEntry.turn?.id
      ) {
        const freshIsStart = isReviewStartEntry(freshEntry);
        const retainedIsStart = isReviewStartEntry(retainedEntry);
        if (freshIsStart && !retainedIsStart) {
          mergedSuffix.push(freshEntry);
          freshIndex += 1;
          continue;
        }
        if (!freshIsStart && retainedIsStart) {
          break;
        }
      }
      const freshTimestamp = transcriptRefreshOrderTimestamp(freshEntry);
      if (
        typeof freshTimestamp === "number"
        && freshTimestamp > retainedTimestamp
      ) {
        break;
      }
      mergedSuffix.push(freshEntry);
      freshIndex += 1;
    }
    mergedSuffix.push(retainedEntry);
    retainedIndex += 1;
  }
  mergedSuffix.push(...freshSuffix.slice(freshIndex));

  return [
    ...entries.slice(0, trailingInsertionFloor),
    ...mergedSuffix,
  ];
}

function transcriptRefreshOrderTimestamp(
  entry: AppServerThreadEntry,
): number | undefined {
  if (typeof entry.createdAt === "number") {
    return entry.createdAt;
  }
  if (typeof entry.turn?.startedAt === "number") {
    return entry.turn.startedAt;
  }
  return typeof entry.turn?.completedAt === "number"
    ? entry.turn.completedAt
    : undefined;
}

function findUniqueLogicalTranscriptRefreshMatch(
  freshEntry: AppServerThreadEntry,
  retainedMatchIndex: LogicalTranscriptMatchIndex,
  matchedRetainedEntries: ReadonlySet<AppServerThreadEntry>,
): AppServerThreadEntry | undefined {
  const freshTurnId = transcriptEntryTurnId(freshEntry);
  const candidates = logicalTranscriptMatchCandidates(
    freshEntry,
    retainedMatchIndex,
    freshTurnId,
  );
  const matches = (retainedEntry: AppServerThreadEntry) => {
    if (matchedRetainedEntries.has(retainedEntry)) {
      return false;
    }
    const retainedTurnId = transcriptEntryTurnId(retainedEntry);
    if (freshTurnId && retainedTurnId && freshTurnId !== retainedTurnId) {
      return false;
    }
    if (
      freshEntry.type === "message" &&
      retainedEntry.type === "message" &&
      freshEntry.phase &&
      retainedEntry.phase &&
      freshEntry.phase !== retainedEntry.phase
    ) {
      return false;
    }

    if (
      freshEntry.type === "message" &&
      retainedEntry.type === "message" &&
      freshEntry.id !== retainedEntry.id &&
      !isPendingEntryId(retainedEntry.id) &&
      isSteeredMessage(freshEntry) !== isSteeredMessage(retainedEntry)
    ) {
      return false;
    }

    return transcriptEntriesMatch(freshEntry, retainedEntry);
  };
  return findOnlyTurnAwareMatch(freshTurnId, candidates, matches);
}

// A row of the same turn outranks a turnless row with the same text: a
// repeated send is told apart by its turn alone.
function findOnlyTurnAwareMatch(
  turnId: string | undefined,
  candidates: AppServerThreadEntry[],
  matches: (candidate: AppServerThreadEntry) => boolean,
): AppServerThreadEntry | undefined {
  const sameTurnMatch = turnId
    ? findOnlyTranscriptMatch(candidates, (candidate) =>
        transcriptEntryTurnId(candidate) === turnId && matches(candidate))
    : undefined;
  return sameTurnMatch ?? findOnlyTranscriptMatch(candidates, matches);
}

// A sent message carries the turn it opened as sentTurnId until the owner's
// copy, which carries turn metadata, replaces it.
function transcriptEntryTurnId(entry: AppServerThreadEntry): string | undefined {
  return entry.turn?.id ?? (entry.type === "message" ? readSentTurnId(entry) : undefined);
}

function isCodexImageBoundaryText(value: string): boolean {
  const trimmed = value.trim();
  return /^<image\b[^>]*>$/i.test(trimmed) || /^<\/image>$/i.test(trimmed);
}

function stripCodexImageBoundaryText(value: string): string {
  const lines = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (!lines.some((line) => isCodexImageBoundaryText(line))) {
    return value;
  }

  return lines
    .filter((line) => !isCodexImageBoundaryText(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function stripPwrAgentPdfContext(value: string): string {
  return value
    .replace(
      /\s*<pwragent-pdf-context>[\s\S]*?<\/pwragent-pdf-context>\s*/giu,
      "\n",
    )
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function normalizeComposerFileReferenceText(value: string): string {
  return stripPwrAgentPdfContext(stripCodexImageBoundaryText(value)).replace(
    /\[@([^\]]+)\]\([^)]*\)/gu,
    (_reference, name: string) => `@${name}`,
  );
}

function shouldPreserveOptimisticMessagePresentation(
  message: AppServerThreadMessage,
  entry: AppServerThreadMessageEntry,
): boolean {
  return (
    stripCodexImageBoundaryText(message.text) !==
      stripCodexImageBoundaryText(entry.text)
    && normalizeComposerFileReferenceText(message.text) ===
      normalizeComposerFileReferenceText(entry.text)
  );
}

function stripCodexImageBoundaryParts(
  parts: AppServerThreadMessagePart[] | undefined
): AppServerThreadMessagePart[] | undefined {
  if (!parts?.length) {
    return parts;
  }

  let changed = false;
  const strippedParts = parts.flatMap((part): AppServerThreadMessagePart[] => {
    if (part.type !== "text") {
      return [part];
    }

    const text = stripCodexImageBoundaryText(part.text);
    changed = changed || text !== part.text;
    return text ? [{ ...part, text }] : [];
  });

  if (!changed) {
    return parts;
  }

  return strippedParts.length > 0 ? strippedParts : undefined;
}

function normalizeMessageImageBoundaryText<
  T extends AppServerThreadMessage | AppServerThreadMessageEntry,
>(message: T): T {
  const text = stripCodexImageBoundaryText(message.text);
  const parts = stripCodexImageBoundaryParts(message.parts);
  if (text === message.text && parts === message.parts) {
    return message;
  }

  const nextMessage = {
    ...message,
    text,
  };
  if (parts) {
    return {
      ...nextMessage,
      parts,
    };
  }

  delete (nextMessage as { parts?: AppServerThreadMessagePart[] }).parts;
  return nextMessage;
}

const normalizedReadResponses = new WeakSet<AppServerReadThreadResponse>();

function normalizeReadThreadResponse(
  response: AppServerReadThreadResponse
): AppServerReadThreadResponse {
  if (normalizedReadResponses.has(response)) {
    return response;
  }
  let changed = Boolean(response.display);
  const entries = response.replay.entries.map((entry) => {
    if (entry.type === "activity") {
      const details = normalizeCommandDetailIds(response.backend, entry.details, entry);
      if (details === entry.details) return entry;
      changed = true;
      return { ...entry, details };
    }
    if (entry.type !== "message") {
      return entry;
    }

    const normalizedEntry = normalizeMessageImageBoundaryText(entry);
    changed = changed || normalizedEntry !== entry;
    return normalizedEntry;
  });
  const messages = (response.display ? entries.filter((entry) => entry.type === "message") : response.replay.messages).map((message) => {
    const normalizedMessage = normalizeMessageImageBoundaryText(message);
    changed = changed || normalizedMessage !== message;
    return normalizedMessage;
  });

  if (!changed) {
    normalizedReadResponses.add(response);
    return response;
  }

  const normalized: AppServerReadThreadResponse = {
    ...response,
    replay: {
      ...response.replay,
      entries,
      messages,
    },
  };
  normalizedReadResponses.add(normalized);
  return normalized;
}

export function resolveConditionalThreadReadResponse(
  fetchedResponse: AppServerReadThreadResponse,
  previousResponse: AppServerReadThreadResponse | undefined,
): AppServerReadThreadResponse {
  if (fetchedResponse.unchanged) {
    if (
      !previousResponse?.replayRevision
      || previousResponse.replayRevision !== fetchedResponse.replayRevision
    ) {
      throw new Error("Thread owner returned an unchanged page without a matching cached revision.");
    }
    const base = normalizedReadResponses.has(previousResponse)
      ? previousResponse
      : normalizeReadThreadResponse(previousResponse);
    const resolved: AppServerReadThreadResponse = {
      ...base,
      fetchedAt: fetchedResponse.fetchedAt,
      readDurationMs: fetchedResponse.readDurationMs,
      unchanged: false,
    };
    normalizedReadResponses.add(resolved);
    return resolved;
  }
  if (fetchedResponse.replayDelta) {
    const { preservedPrefixCount, prefixHash } = fetchedResponse.replayDelta;
    const matchedCheckpoint = previousResponse?.replayPrefixCheckpoints?.some(
      (checkpoint) => checkpoint.count === preservedPrefixCount && checkpoint.hash === prefixHash,
    );
    if (
      !previousResponse
      || !matchedCheckpoint
      || !Number.isSafeInteger(preservedPrefixCount)
      || preservedPrefixCount <= 0
      || preservedPrefixCount > previousResponse.replay.entries.length
    ) {
      throw new Error("Thread owner returned a transcript delta without a matching cached prefix.");
    }
    const base = normalizedReadResponses.has(previousResponse)
      ? previousResponse
      : normalizeReadThreadResponse(previousResponse);
    const { replayDelta: _replayDelta, ...normalizedDelta } =
      normalizeReadThreadResponse(fetchedResponse);
    const preservesWholePreviousEntries = preservedPrefixCount === base.replay.entries.length;
    const entries = preservesWholePreviousEntries && normalizedDelta.replay.entries.length === 0
      ? base.replay.entries
      : [
          ...base.replay.entries.slice(0, preservedPrefixCount),
          ...normalizedDelta.replay.entries,
        ];
    let messages: AppServerReadThreadResponse["replay"]["messages"];
    if (normalizedDelta.display) {
      if (preservesWholePreviousEntries) {
        const appendedMessages = normalizedDelta.replay.entries.filter(
          (entry): entry is AppServerThreadMessageEntry => entry.type === "message",
        );
        messages = appendedMessages.length === 0
          ? base.replay.messages
          : [...base.replay.messages, ...appendedMessages];
      } else {
        messages = entries.filter(
          (entry): entry is AppServerThreadMessageEntry => entry.type === "message",
        );
      }
    } else {
      messages = normalizedDelta.replay.messages;
    }
    const resolved: AppServerReadThreadResponse = {
      ...normalizedDelta,
      replay: {
        ...normalizedDelta.replay,
        entries,
        messages,
      },
    };
    normalizedReadResponses.add(resolved);
    return resolved;
  }
  return normalizeReadThreadResponse(fetchedResponse);
}

function hasImageParts(
  message: Pick<AppServerThreadMessageEntry | AppServerThreadMessage, "parts">
): boolean {
  return Boolean(message.parts?.some((part) => part.type === "image"));
}

function imageMessageSources(
  sources: AppServerThreadEntry[]
): AppServerThreadMessageEntry[] {
  return sources.filter(
    (entry): entry is AppServerThreadMessageEntry =>
      entry.type === "message" && entry.role === "user" && hasImageParts(entry)
  );
}

function mergeImagePartsFromSources<
  T extends AppServerThreadMessage | AppServerThreadMessageEntry,
>(
  message: T,
  sources: AppServerThreadMessageEntry[],
  targets: AppServerThreadMessage[],
): T {
  if (message.role !== "user") {
    return message;
  }

  const exact = sources.find((candidate) => candidate.id === message.id);
  // Text, not the sent turn: a steer in the launchpad's turn shares that
  // turn, and must not inherit the launchpad prompt's attachments.
  const optimistic = sources.filter((candidate) => candidate.id.startsWith("optimistic-launchpad-")
    && messageTextMatchesEntry(message, candidate)
    && candidate.createdAt !== undefined && message.createdAt !== undefined
    && message.createdAt >= candidate.createdAt);
  // Text alone is not identity: repeated captions (including empty captions)
  // can belong to entirely different attachments. Only an unambiguous send
  // echo may bridge the optimistic and provider message IDs.
  const source = exact ?? (optimistic.length === 1
    && targets.filter((target) => messageTextMatchesEntry(target, optimistic[0])).length === 1
    ? optimistic[0] : undefined);
  if (!source?.parts || source.parts.filter((part) => part.type === "image").length
    <= (message.parts ?? []).filter((part) => part.type === "image").length) {
    return message;
  }

  // An active-turn echo can carry only some attachments. Keep the complete
  // submitted presentation until the authoritative image set catches up.
  return {
    ...message,
    parts: source.parts,
  };
}

function mergeImagePartsIntoResponse(
  response: AppServerReadThreadResponse | undefined,
  sources: AppServerThreadEntry[]
): AppServerReadThreadResponse | undefined {
  if (!response || sources.length === 0) {
    return response;
  }

  const imageSources = imageMessageSources(sources);
  if (imageSources.length === 0) {
    return response;
  }

  const targets = [...new Map([
    ...response.replay.messages,
    ...response.replay.entries.filter((entry): entry is AppServerThreadMessageEntry => entry.type === "message"),
  ].map((message) => [message.id, message])).values()];
  let changed = false;
  const entries = response.replay.entries.map((entry) => {
    if (entry.type !== "message") {
      return entry;
    }

    const nextEntry = mergeImagePartsFromSources(entry, imageSources, targets);
    changed = changed || nextEntry !== entry;
    return nextEntry;
  });
  const messages = response.replay.messages.map((message) => {
    const nextMessage = mergeImagePartsFromSources(message, imageSources, targets);
    changed = changed || nextMessage !== message;
    return nextMessage;
  });

  if (!changed) {
    return response;
  }

  return {
    ...response,
    replay: {
      ...response.replay,
      entries,
      messages,
    },
  };
}

function buildEmptyResponse(params: {
  backend: NavigationThreadSummary["source"];
  threadId: NavigationThreadSummary["id"];
}): AppServerReadThreadResponse {
  return {
    backend: params.backend,
    fetchedAt: Date.now(),
    threadId: params.threadId,
    replay: {
      entries: [],
      messages: [],
      pagination: {
        supportsPagination: false,
        hasPreviousPage: false,
      },
    },
  };
}

function getEnvironmentSetupHydrationVersion(
  thread: Pick<NavigationThreadSummary, "codexEnvironmentRuntime">
): string | undefined {
  const runtime = thread.codexEnvironmentRuntime;
  if (!runtime?.setupStatus || !runtime.setupCommand) {
    return undefined;
  }

  return [
    runtime.environmentId,
    runtime.setupStatus,
    runtime.setupExitCode ?? "",
    runtime.setupDurationMs ?? "",
    runtime.setupOutput?.length ?? "",
  ].join(":");
}

function getThreadHydrationVersion(
  thread: Pick<
    NavigationThreadSummary,
    "codexEnvironmentRuntime" | "updatedAt"
  >
): string {
  return [
    typeof thread.updatedAt === "number" ? thread.updatedAt : "unknown",
    getEnvironmentSetupHydrationVersion(thread) ?? "no-setup",
  ].join(":");
}

function hashReplayKeyString(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${value.length}:${(hash >>> 0).toString(36)}`;
}

type ReplayActivityIndex = {
  entryIds: Set<string>;
  activityIds: Set<string>;
  activityById: Map<string, AppServerThreadActivityEntry>;
  turnIds: Set<string>;
  completedTurnIds: Set<string>;
  tokenUsageByKey: Map<string, AppServerThreadActivityEntry[]>;
  byDetailId: Map<string, AppServerThreadActivityEntry[]>;
  byCommand: Map<string, AppServerThreadActivityEntry[]>;
  byDiffHash: Map<string, AppServerThreadActivityEntry[]>;
};

const replayActivityIndexes = new WeakMap<
  AppServerThreadEntry[],
  ReplayActivityIndex
>();

function pushActivityBucket(
  map: Map<string, AppServerThreadActivityEntry[]>,
  key: string,
  entry: AppServerThreadActivityEntry,
): void {
  const bucket = map.get(key);
  if (bucket) {
    if (bucket[bucket.length - 1] !== entry) {
      bucket.push(entry);
    }
  } else {
    map.set(key, [entry]);
  }
}

function getReplayActivityIndex(entries: AppServerThreadEntry[]): ReplayActivityIndex {
  const cached = replayActivityIndexes.get(entries);
  if (cached) {
    return cached;
  }
  const index: ReplayActivityIndex = {
    entryIds: new Set(),
    activityIds: new Set(),
    activityById: new Map(),
    turnIds: new Set(),
    completedTurnIds: new Set(),
    tokenUsageByKey: new Map(),
    byDetailId: new Map(),
    byCommand: new Map(),
    byDiffHash: new Map(),
  };
  for (const entry of entries) {
    index.entryIds.add(entry.id);
    if (entry.turn?.id) {
      index.turnIds.add(entry.turn.id);
      if (isCompletedTurnMetadata(entry.turn)) {
        index.completedTurnIds.add(entry.turn.id);
      }
    }
    if (entry.type !== "activity") {
      continue;
    }
    index.activityIds.add(entry.id);
    index.activityById.set(entry.id, entry);
    if (isTokenUsageActivityEntry(entry)) {
      const scope = tokenUsageActivityScope(entry) ?? "";
      pushActivityBucket(index.tokenUsageByKey, `${scope}\0${entry.summary}`, entry);
      continue;
    }
    for (const detail of entry.details) {
      pushActivityBucket(index.byDetailId, detail.id, entry);
      if (detail.command?.displayCommand && !hasOpaqueCommandId(detail)) {
        pushActivityBucket(index.byCommand, detail.command.displayCommand, entry);
      }
      if (detail.fileDiff?.diff) {
        pushActivityBucket(
          index.byDiffHash,
          hashReplayKeyString(detail.fileDiff.diff),
          entry,
        );
      }
    }
  }
  replayActivityIndexes.set(entries, index);
  return index;
}

// Both replay and optimistic entries are immutable. Output chunks replace one
// live entry, so retain reconciliation results for all the unchanged entries.
// Weak keys release these results when a thread or replay snapshot is evicted.
const replayActivityMatches = new WeakMap<
  AppServerThreadEntry[],
  WeakMap<AppServerThreadActivityEntry, boolean>
>();
const replayActivityExactMatches = new WeakMap<
  AppServerThreadEntry[],
  WeakMap<AppServerThreadActivityEntry, boolean>
>();

type ActivityDetailIndex = {
  detailById: Map<string, AppServerThreadActivityDetail>;
  inProgressIds: Set<string>;
  terminalIds: Set<string>;
  hasOpaqueCommandIds: boolean;
  completedOutputFiles?: AppServerThreadActivityDetail[];
};

const activityDetailIndexes = new WeakMap<
  AppServerThreadActivityEntry,
  ActivityDetailIndex
>();

function readActivityDetailStatus(
  entry: AppServerThreadActivityEntry,
  detail: AppServerThreadActivityDetail,
): AppServerThreadActivityDetail["status"] {
  // ACP replay can put the status on the row instead of its single detail.
  return detail.status ?? (entry.details.length === 1 ? entry.status : undefined);
}

function isReplayDetailTerminal(
  entry: AppServerThreadActivityEntry,
  detail: AppServerThreadActivityDetail,
): boolean {
  const status = hasOpaqueCommandId(detail) ? readActivityDetailStatus(entry, detail) : detail.status;
  return isTerminalActivityStatus(status);
}

function getActivityDetailIndex(
  entry: AppServerThreadActivityEntry,
): ActivityDetailIndex {
  const cached = activityDetailIndexes.get(entry);
  if (cached) {
    return cached;
  }
  const detailById = new Map<string, AppServerThreadActivityDetail>();
  const inProgressIds = new Set<string>();
  const terminalIds = new Set<string>();
  let hasOpaqueCommandIds = false;
  let completedOutputFiles: AppServerThreadActivityDetail[] | undefined;
  for (const detail of entry.details) {
    detailById.set(detail.id, detail);
    hasOpaqueCommandIds ||= hasOpaqueCommandId(detail);
    if (detail.outputFiles?.length && detail.status === "completed") {
      completedOutputFiles ??= [];
      completedOutputFiles.push(detail);
    }
    if (readActivityDetailStatus(entry, detail) === "in_progress") {
      inProgressIds.add(detail.id);
    } else if (isReplayDetailTerminal(entry, detail)) {
      terminalIds.add(detail.id);
    }
  }
  const index: ActivityDetailIndex = {
    detailById, inProgressIds, terminalIds, hasOpaqueCommandIds, completedOutputFiles,
  };
  activityDetailIndexes.set(entry, index);
  return index;
}

function replayCandidateLacksLiveDetail(
  candidate: AppServerThreadActivityEntry,
  optimistic: AppServerThreadActivityEntry,
): boolean {
  if (candidate.details === optimistic.details) return false;
  const { inProgressIds, detailById } = getActivityDetailIndex(candidate);
  const sameRow = candidate.id === optimistic.id;
  if (inProgressIds.size === 0 && !sameRow) return false;
  for (const detail of optimistic.details) {
    // An undated replay item can arrive before either lifecycle notification.
    // Keep its override until the read carries the observed status and dates.
    const saved = sameRow ? detailById.get(detail.id) : undefined;
    if (saved && (
      (readActivityDetailStatus(candidate, saved) === undefined && detail.status !== undefined)
      || (saved.startedAtMs === undefined && detail.startedAtMs !== undefined)
      || (saved.completedAtMs === undefined && detail.completedAtMs !== undefined)
    )) {
      return true;
    }
    if (!isTerminalActivityStatus(detail.status)) continue;
    if (
      inProgressIds.has(detail.id)
      || inProgressIds.has(firstReplayDetailId(detail))
      || (canHaveCommandActions(detail) && detail.id.endsWith("-1") && inProgressIds.has(detail.id.slice(0, -2)))
    ) {
      return true;
    }
  }
  return false;
}

function replayDetailMatchesOptimisticDetail(
  index: ReplayActivityIndex,
  detail: AppServerThreadActivityDetail,
): boolean {
  const expandedId = firstReplayDetailId(detail);
  const exactCandidates = index.byDetailId.get(detail.id);
  const expandedCandidates = index.byDetailId.get(expandedId);
  if (!exactCandidates?.length && !expandedCandidates?.length) {
    return false;
  }
  if (!isTerminalActivityStatus(detail.status)) {
    return true;
  }
  const matchesTerminal = (candidate: AppServerThreadActivityEntry): boolean => {
    const { terminalIds } = getActivityDetailIndex(candidate);
    return terminalIds.has(detail.id) || terminalIds.has(expandedId);
  };
  return Boolean(
    exactCandidates?.some(matchesTerminal)
    || expandedCandidates?.some(matchesTerminal),
  );
}

/**
 * The replay holds this live row under its own ids. A command-text or diff
 * match cannot settle a row the read could not have seen: the same command
 * run again matches the text of its earlier run.
 */
function hasExactReplayActivity(
  entries: AppServerThreadEntry[],
  optimistic: AppServerThreadActivityEntry,
): boolean {
  let matches = replayActivityExactMatches.get(entries);
  if (!matches) {
    matches = new WeakMap();
    replayActivityExactMatches.set(entries, matches);
  }
  const cached = matches.get(optimistic);
  if (cached !== undefined) {
    return cached;
  }
  const index = getReplayActivityIndex(entries);
  let matched = false;
  const replayEntry = index.activityById.get(optimistic.id);
  if (replayEntry) {
    matched = !replayCandidateLacksLiveDetail(replayEntry, optimistic);
  } else if (
    optimistic.details.length > 0
    && optimistic.details.every((detail) => replayDetailMatchesOptimisticDetail(index, detail))
  ) {
    matched = true;
  }
  matches.set(optimistic, matched);
  return matched;
}

function hasMatchingReplayActivity(
  entries: AppServerThreadEntry[],
  optimistic: AppServerThreadActivityEntry,
): boolean {
  let matches = replayActivityMatches.get(entries);
  if (!matches) {
    matches = new WeakMap();
    replayActivityMatches.set(entries, matches);
  }
  const cached = matches.get(optimistic);
  if (cached !== undefined) {
    return cached;
  }
  const index = getReplayActivityIndex(entries);
  let matched = false;
  if (isTokenUsageActivityEntry(optimistic)) {
    const scope = tokenUsageActivityScope(optimistic) ?? "";
    const candidates = index.tokenUsageByKey.get(`${scope}\0${optimistic.summary}`);
    matched = Boolean(
      candidates?.some((candidate) => activityEntriesMatch(candidate, optimistic)),
    );
  } else if (index.activityById.has(optimistic.id)) {
    const replayEntry = index.activityById.get(optimistic.id)!;
    matched = !replayCandidateLacksLiveDetail(replayEntry, optimistic);
  } else if (optimistic.details.length > 0) {
    const firstDetail = optimistic.details[0]!;
    const exactById = index.byDetailId.get(firstDetail.id);
    const expandedId = firstReplayDetailId(firstDetail);
    const expandedById = expandedId === firstDetail.id ? undefined : index.byDetailId.get(expandedId);
    const command = firstDetail.command?.displayCommand;
    const byFallback = command
      ? (hasOpaqueCommandId(firstDetail) ? undefined : index.byCommand.get(command))
      : firstDetail.fileDiff?.diff
        ? index.byDiffHash.get(hashReplayKeyString(firstDetail.fileDiff.diff))
        : undefined;
    const matchesCandidate = (candidate: AppServerThreadActivityEntry): boolean =>
      activityEntriesMatch(candidate, optimistic)
      && !replayCandidateLacksLiveDetail(candidate, optimistic);
    if (
      exactById?.some(matchesCandidate)
      || expandedById?.some(matchesCandidate)
    ) {
      matched = true;
    } else if (byFallback?.some(matchesCandidate)) {
      matched = true;
    }
  }
  matches.set(optimistic, matched);
  return matched;
}

// Only Codex records sleeps, so another backend's read is not scanned.
function withLiveSleepOutcomes(
  response: AppServerReadThreadResponse,
  liveEntries: readonly AppServerThreadEntry[],
): AppServerReadThreadResponse {
  if (response.backend !== "codex") return response;
  const entries = preserveLiveSleepOutcomes(response.replay.entries, liveEntries);
  return entries === response.replay.entries
    ? response
    : { ...response, replay: { ...response.replay, entries } };
}

function pruneOptimisticEntries(
  optimisticEntries: AppServerThreadEntry[],
  response: AppServerReadThreadResponse | undefined,
  reconciledLaunchpadMessageId?: string,
  launchpadMessageCandidate?: LaunchpadMessageCandidate,
  options: {
    retainInProgressReviews?: boolean;
    seenAfterCapture?: (entry: AppServerThreadEntry) => boolean;
    droppedSkippedTurns?: boolean;
    pruneSkippedReviews?: boolean;
    activeTurnId?: string;
  } = {},
): AppServerThreadEntry[] {
  if (!response) {
    return optimisticEntries;
  }

  const replayIndex = getReplayActivityIndex(response.replay.entries);
  const latestResponseTurnId = latestTranscriptTurnId(response.replay.entries);
  const latestResponseCreatedAt = latestTranscriptCreatedAt(response.replay.entries);
  const isSupersededOlderTurn = (entry: AppServerThreadEntry): boolean => {
    if (options.seenAfterCapture?.(entry)) {
      return false;
    }
    const turnId = entry.turn?.id;
    if (options.activeTurnId && turnId === options.activeTurnId) {
      return false;
    }
    if (!latestResponseTurnId || turnId === latestResponseTurnId) {
      return false;
    }
    // A paginated refresh restarted history from this page's cursor, so any
    // pre-capture row from an earlier turn absent from this page belongs
    // behind that cursor, even if the viewer missed its turn/completed or its
    // local clock ran ahead of the owner's.
    if (options.droppedSkippedTurns && turnId && !replayIndex.turnIds.has(turnId)) {
      return true;
    }
    const turnCompleted =
      isCompletedTurnMetadata(entry.turn)
      || (turnId !== undefined && replayIndex.completedTurnIds.has(turnId));
    return (
      turnCompleted
      && !isEntryNewerThanHydratedTranscript(entry, latestResponseCreatedAt)
    );
  };
  // A parked call can finish after its group was hydrated. Keep its original slot.
  const mergedFileDetails = new Set<AppServerThreadActivityDetail>();
  const updatesByRow = new Map<AppServerThreadActivityEntry, AppServerThreadActivityDetail[]>();
  for (const entry of optimisticEntries) {
    if (entry.type !== "activity") continue;
    const outputFiles = getActivityDetailIndex(entry).completedOutputFiles;
    if (!outputFiles) continue;
    for (const detail of outputFiles) {
      const match = (
        replayIndex.byDetailId.get(detail.id)
        ?? replayIndex.byDetailId.get(firstReplayDetailId(detail))
      )?.find((row) => row.turn?.id === entry.turn?.id);
      if (!match) continue;
      const updates = updatesByRow.get(match);
      if (updates) updates.push(detail);
      else updatesByRow.set(match, [detail]);
    }
  }
  const fileRevisions: AppServerThreadActivityEntry[] = [];
  for (const [row, updates] of updatesByRow) {
    const revised = reconcileActivityOutputFiles(row, updates, mergedFileDetails);
    if (revised !== row) fileRevisions.push(revised);
  }
  const retained = optimisticEntries.map((entry) => {
    if (entry.type !== "activity" || !entry.id.startsWith("live-tools-")) {
      return entry;
    }
    // A read can acknowledge only the first commands of a live bucket. Keep
    // its unseen suffix, rather than rendering the acknowledged commands in
    // both the replay row and the live row.
    const acknowledged = completedReplayToolDetails(response.replay.entries)
      .get(entry.turn?.id ?? "");
    const unacknowledged = retainUnacknowledgedLiveToolDetails(entry.details, acknowledged);
    const details = mergedFileDetails.size
      ? unacknowledged.filter((detail) => !mergedFileDetails.has(detail))
      : unacknowledged;
    return details.length === entry.details.length ? entry : {
      ...entry,
      details,
      summary: summarizeLiveActivity(details),
      ...summarizeActivityLifecycle(details),
    };
  }).filter((entry) => {
    if (entry.type === "message") {
      if (isSupersededOlderTurn(entry)) {
        return false;
      }
      const isLaunchpadPlaceholder =
        entry.id === launchpadMessageCandidate?.entry.id;
      if (isLaunchpadPlaceholder && launchpadMessageCandidate) {
        return !response.replay.entries.some(
          (candidate) =>
            candidate.type === "message"
            && candidate.id !== reconciledLaunchpadMessageId
            && matchesAuthoritativeLaunchpadMessage(
              candidate,
              launchpadMessageCandidate,
            )
        );
      }
      // Completion can promote a pending copy into the replay while its
      // provider echo is still missing. That copy cannot acknowledge a
      // later send with the same text. Use renderable rows for turn matches
      // because replay.messages need not carry turn metadata.
      return !response.replay.messages.some((message) => {
        if (
          message.id === reconciledLaunchpadMessageId
          || isPendingEntryId(message.id)
        ) {
          return false;
        }
        if (isSteeredMessage(message)) {
          const messageSeq = readRendererSequence(message);
          const entrySeq = readRendererSequence(entry);
          if (
            typeof messageSeq === "number"
            && typeof entrySeq === "number"
            && messageSeq > entrySeq
          ) {
            return false;
          }
        }
        return messageMatchesOptimisticEntry(message, entry, {
          allowImageUrlMismatch: true,
        });
      }) && !(readSentTurnId(entry) && response.replay.entries.some((candidate) =>
        candidate.type === "message"
        && candidate.id !== reconciledLaunchpadMessageId
        && messageEchoesSentTurn(candidate, entry)
      ));
    }

    if (entry.type === "review") {
      if (hasMatchingReplayReview(response.replay.entries, entry, options.retainInProgressReviews)) {
        return false;
      }
      if (
        options.pruneSkippedReviews
        && !options.seenAfterCapture?.(entry)
        && latestResponseTurnId
        && entry.turn?.id
        && entry.turn.id !== latestResponseTurnId
        && entry.turn.id !== options.activeTurnId
        && !replayIndex.turnIds.has(entry.turn.id)
      ) {
        return false;
      }
      return true;
    }

    if (entry.type === "activity") {
      if (entry.id.startsWith("live-tools-") && entry.details.length === 0) {
        return false;
      }
      // Replay has a block entry only for a turn the block ended. A block
      // Codex recovered from has no protocol record, so the turn moving out
      // of the latest position must not drop it; only its replay twin does.
      if (isProviderResponseBlockEntry(entry)) {
        return !hasMatchingReplayActivity(response.replay.entries, entry);
      }
      if (isSupersededOlderTurn(entry)) {
        return false;
      }

      // The terminal-ID pass above already removed acknowledged ACP calls.
      // Keep live details available to project onto any still-running replay rows.
      if (response.backend.startsWith("acp:") && entry.id.startsWith("live-tools-")
        && getActivityDetailIndex(entry).hasOpaqueCommandIds) {
        return true;
      }
      // A row observed after a read was issued cannot be in that snapshot.
      // Only an exact replay match settles it, even if turn/completed has
      // since restamped the stored rows.
      const seenAfterCapture = options.seenAfterCapture?.(entry) ?? false;
      if (!seenAfterCapture && isLiveToolRowSettledByReplay(response.replay.entries, entry)) {
        return false;
      }

      return seenAfterCapture && !isTokenUsageActivityEntry(entry)
        ? !hasExactReplayActivity(response.replay.entries, entry)
        : !hasMatchingReplayActivity(response.replay.entries, entry);
    }

    if (replayIndex.entryIds.has(entry.id)) {
      return false;
    }
    if (isSupersededOlderTurn(entry)) {
      return false;
    }
    return true;
  });
  return fileRevisions.length ? [...retained, ...fileRevisions] : retained;
}

const completedReplayToolDetailCache = new WeakMap<AppServerThreadEntry[], Map<string, Set<string>>>();

function completedReplayToolDetails(entries: AppServerThreadEntry[]): Map<string, Set<string>> {
  const cached = completedReplayToolDetailCache.get(entries);
  if (cached) {
    return cached;
  }
  const byTurn = new Map<string, Set<string>>();
  for (const entry of entries) {
    if (entry.type !== "activity" || !entry.turn?.id) continue;
    for (const detail of entry.details) {
      if (!isReplayDetailTerminal(entry, detail)) continue;
      const ids = byTurn.get(entry.turn.id) ?? new Set<string>();
      ids.add(detail.id);
      byTurn.set(entry.turn.id, ids);
    }
  }
  completedReplayToolDetailCache.set(entries, byTurn);
  return byTurn;
}

// Keyed by the immutable replay array, like `replayActivityMatches` below:
// pruning runs on every streamed output chunk, and the replay only changes
// when a refresh replaces it.
const replaySettledToolTurnIds = new WeakMap<AppServerThreadEntry[], Set<string>>();

/**
 * A live tool row is the renderer's running copy of a turn's commands. Once
 * the replay holds that turn settled, with tool rows of its own, the replay is
 * the record of them and the live copy only repeats it.
 *
 * Matching each live row against a replay row cannot establish that. A
 * command Codex parses into actions (a read, a search, a listing) replays as
 * `<item>-<n>` details that carry no command text, while the live row keeps
 * the bare item id and the command, so the live row matches nothing. The turn
 * that had just finished then listed those commands twice ("6 tool updates"
 * for 3) until the next turn started and the older-turn rule above dropped
 * them.
 */
function liveNotificationItemId(notification: { params?: unknown }): string | undefined {
  const params = notification.params as { item?: { id?: unknown }; itemId?: unknown } | undefined;
  const id = params?.item?.id ?? params?.itemId;
  return typeof id === "string" ? id : undefined;
}

function liveRowsSeenAfterCapture(
  observedVersions: ReadonlyMap<string, number> | undefined,
  captureVersion: number | undefined,
): ((entry: AppServerThreadEntry) => boolean) | undefined {
  if (!observedVersions?.size) {
    return undefined;
  }
  const capture = captureVersion ?? 0;
  return (entry) =>
    (observedVersions.get(entry.id) ?? 0) > capture
    || (entry.type === "activity"
      && entry.details.some((detail) => {
        if ((observedVersions.get(detail.id) ?? 0) > capture) {
          return true;
        }
        if (hasOpaqueCommandId(detail)) return false;
        const parentId = detail.id.replace(/-\d+$/, "");
        return parentId !== detail.id && (observedVersions.get(parentId) ?? 0) > capture;
      }));
}

function isLiveToolRowSettledByReplay(
  entries: AppServerThreadEntry[],
  entry: AppServerThreadActivityEntry,
): boolean {
  const turnId = entry.turn?.id;
  if (!turnId || !entry.id.startsWith("live-tools-")) {
    return false;
  }
  let settled = replaySettledToolTurnIds.get(entries);
  if (!settled) {
    settled = new Set();
    for (const candidate of entries) {
      if (
        candidate.type === "activity"
        && candidate.turn?.id
        && !candidate.id.startsWith("live-")
        && !isTokenUsageActivityEntry(candidate)
        && isCompletedTurnMetadata(candidate.turn)
      ) {
        settled.add(candidate.turn.id);
      }
    }
    replaySettledToolTurnIds.set(entries, settled);
  }
  return settled.has(turnId);
}

function latestTranscriptCreatedAt(entries: AppServerThreadEntry[]): number | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const createdAt = entries[index]?.createdAt;
    if (typeof createdAt === "number") {
      return createdAt;
    }
  }

  return undefined;
}

function isEntryNewerThanHydratedTranscript(
  entry: AppServerThreadEntry,
  latestResponseCreatedAt: number | undefined
): boolean {
  return (
    typeof entry.createdAt === "number" &&
    typeof latestResponseCreatedAt === "number" &&
    entry.createdAt > latestResponseCreatedAt
  );
}

function isCompletedTurnMetadata(
  turn: AppServerThreadTurnMetadata | undefined
): boolean {
  return Boolean(
    turn &&
      (turn.status === "completed" ||
        turn.status === "failed" ||
        turn.status === "cancelled" ||
        turn.status === "interrupted" ||
        typeof turn.durationMs === "number" ||
        typeof turn.completedAt === "number")
  );
}

function activityEntriesMatch(
  candidate: AppServerThreadActivityEntry,
  optimisticEntry: AppServerThreadActivityEntry
): boolean {
  const tokenUsageMatch =
    isTokenUsageActivityEntry(candidate) && isTokenUsageActivityEntry(optimisticEntry);
  if (
    tokenUsageMatch &&
    tokenUsageActivityScope(candidate) !== tokenUsageActivityScope(optimisticEntry)
  ) {
    return false;
  }

  if (tokenUsageMatch && candidate.summary !== optimisticEntry.summary) {
    return false;
  }

  if (candidate.id === optimisticEntry.id) {
    return true;
  }

  if (optimisticEntry.details.length === 0) {
    return false;
  }

  return activityDetailsMatch(
    candidate.details,
    optimisticEntry.details,
    tokenUsageMatch,
  );
}

function transcriptEntriesMatch(
  candidate: AppServerThreadEntry,
  existingEntry: AppServerThreadEntry
): boolean {
  if (candidate.id === existingEntry.id) {
    return true;
  }

  if (candidate.type !== existingEntry.type) {
    return false;
  }

  if (candidate.type === "message" && existingEntry.type === "message") {
    return messageMatchesOptimisticEntry(
      {
        id: candidate.id,
        role: candidate.role,
        text: candidate.text,
        parts: candidate.parts,
        createdAt: candidate.createdAt,
        turn: candidate.turn,
      },
      existingEntry,
      { allowImageUrlMismatch: true }
    );
  }

  if (candidate.type === "activity" && existingEntry.type === "activity") {
    return activityEntriesMatch(candidate, existingEntry);
  }

  if (candidate.type === "review" && existingEntry.type === "review") {
    return reviewEntriesMatch(candidate, existingEntry);
  }

  return false;
}

type LogicalTranscriptMatchIndex = {
  byKey: Map<string, AppServerThreadEntry[]>;
  byTurnAndKey: Map<string, AppServerThreadEntry[]>;
  turnlessByKey: Map<string, AppServerThreadEntry[]>;
};

function logicalTranscriptMatchKeys(
  entry: AppServerThreadEntry,
): string[] {
  if (entry.type === "message") {
    return [JSON.stringify([
      "message",
      entry.role,
      normalizeComposerFileReferenceText(entry.text),
    ])];
  }

  if (entry.type === "activity") {
    const tokenUsage = isTokenUsageActivityEntry(entry);
    const liveTools = entry.id.startsWith("live-tools-");
    const keys = new Set<string>();
    for (const detail of entry.details) {
      keys.add(JSON.stringify(["activity-detail-id", detail.id]));
      if (liveTools && canHaveCommandActions(detail)) {
        keys.add(JSON.stringify(["activity-detail-id", `${detail.id}-1`]));
      }
      if (tokenUsage) {
        keys.add(JSON.stringify(["activity-detail-label", detail.label]));
      }
      if (detail.command?.displayCommand && !hasOpaqueCommandId(detail)) {
        keys.add(JSON.stringify([
          "activity-command",
          detail.command.displayCommand,
        ]));
      }
      if (detail.fileDiff?.diff) {
        keys.add(JSON.stringify([
          "activity-diff",
          hashReplayKeyString(detail.fileDiff.diff),
        ]));
      }
    }
    return [...keys];
  }

  if (entry.type === "review") {
    const isStart = isReviewStartEntry(entry);
    const keys = reviewEntryLabels(entry).map((label) =>
      JSON.stringify(["review", isStart, label])
    );
    if (isStart && entry.turn?.id) {
      keys.push(JSON.stringify(["review-start-turn", entry.turn.id]));
    }
    return keys;
  }

  if (entry.type === "reasoning") {
    return [JSON.stringify(["reasoning", entry.id])];
  }

  return [];
}

function pushLogicalIndexBucket(
  map: Map<string, AppServerThreadEntry[]>,
  key: string,
  entry: AppServerThreadEntry,
): void {
  const candidates = map.get(key);
  if (candidates) {
    candidates.push(entry);
  } else {
    map.set(key, [entry]);
  }
}

function createLogicalTranscriptMatchIndex(
  entries: AppServerThreadEntry[],
): LogicalTranscriptMatchIndex {
  const byKey = new Map<string, AppServerThreadEntry[]>();
  const byTurnAndKey = new Map<string, AppServerThreadEntry[]>();
  const turnlessByKey = new Map<string, AppServerThreadEntry[]>();
  for (const entry of entries) {
    const turnId = transcriptEntryTurnId(entry);
    for (const key of logicalTranscriptMatchKeys(entry)) {
      pushLogicalIndexBucket(byKey, key, entry);
      if (turnId) {
        pushLogicalIndexBucket(byTurnAndKey, `${turnId}\0${key}`, entry);
      } else {
        pushLogicalIndexBucket(turnlessByKey, key, entry);
      }
    }
  }
  return { byKey, byTurnAndKey, turnlessByKey };
}

function logicalTranscriptMatchCandidates(
  entry: AppServerThreadEntry,
  index: LogicalTranscriptMatchIndex,
  turnId?: string,
): AppServerThreadEntry[] {
  const keys = logicalTranscriptMatchKeys(entry);
  if (keys.length === 1) {
    const key = keys[0]!;
    if (!turnId) {
      return index.byKey.get(key) ?? [];
    }
    const sameTurn = index.byTurnAndKey.get(`${turnId}\0${key}`);
    const turnless = index.turnlessByKey.get(key);
    if (!sameTurn?.length) return turnless ?? [];
    if (!turnless?.length) return sameTurn;
    return [...sameTurn, ...turnless];
  }
  const candidates = new Set<AppServerThreadEntry>();
  for (const key of keys) {
    if (!turnId) {
      for (const candidate of index.byKey.get(key) ?? []) {
        candidates.add(candidate);
      }
    } else {
      for (const candidate of index.byTurnAndKey.get(`${turnId}\0${key}`) ?? []) {
        candidates.add(candidate);
      }
      for (const candidate of index.turnlessByKey.get(key) ?? []) {
        candidates.add(candidate);
      }
    }
  }
  return [...candidates];
}

function findOnlyTranscriptMatch(
  candidates: AppServerThreadEntry[],
  matches: (candidate: AppServerThreadEntry) => boolean,
): AppServerThreadEntry | undefined {
  let match: AppServerThreadEntry | undefined;
  for (const candidate of candidates) {
    if (!matches(candidate)) {
      continue;
    }
    if (match) {
      return undefined;
    }
    match = candidate;
  }
  return match;
}

function findUniqueTranscriptOrderSource(
  entry: AppServerThreadEntry,
  exactSourcesById: ReadonlyMap<string, AppServerThreadEntry>,
  getLogicalContext: () => {
    logicalSourceIndex: LogicalTranscriptMatchIndex;
    readDetailOwners: DetailOwners;
    sourceDetailOwners: DetailOwners;
  },
): AppServerThreadEntry | undefined {
  const exactMatch = exactSourcesById.get(entry.id);
  if (exactMatch) {
    return exactMatch;
  }

  const { logicalSourceIndex, readDetailOwners, sourceDetailOwners } =
    getLogicalContext();
  const entryTurnId = transcriptEntryTurnId(entry);
  // A row matched by content alone must come from the same turn. The same
  // command or reply in another turn is a different row, and taking its time
  // or place moves this row into that turn.
  return findOnlyTurnAwareMatch(
    entryTurnId,
    logicalTranscriptMatchCandidates(entry, logicalSourceIndex, entryTurnId),
    (source) =>
      (typeof source.createdAt === "number" || readRendererSequence(source) !== undefined) &&
      source.id !== entry.id &&
      !(
        entry.type === "message"
        && source.type === "message"
        && !isPendingEntryId(source.id)
        && isSteeredMessage(entry) !== isSteeredMessage(source)
      ) &&
      sameTurnOrUnknown(entry, source) &&
      !sourceToolBelongsToAnotherRow(entry, source, readDetailOwners) &&
      !entryToolHasAnotherSource(entry, source, sourceDetailOwners) &&
      transcriptEntriesMatch(entry, source),
  );
}

function sameTurnOrUnknown(
  entry: AppServerThreadEntry,
  source: AppServerThreadEntry,
): boolean {
  const entryTurnId = transcriptEntryTurnId(entry);
  const sourceTurnId = transcriptEntryTurnId(source);
  return !entryTurnId || !sourceTurnId || entryTurnId === sourceTurnId;
}

// A tool is one row in the read and one in the live ledger, and the tool id
// ties them together. A repeated command still matches other rows by its
// text, and taking such a row's time or place moves this row to where the
// other run happened. So a content match is refused when the live row holds
// a tool the read places in another row, or when this row's own tools sit in
// another live row. A read row whose tool ids the ledger never saw (Codex
// replays parsed commands under new ids) can still match by text.
function sourceToolBelongsToAnotherRow(
  entry: AppServerThreadEntry,
  source: AppServerThreadEntry,
  readDetailOwners: DetailOwners,
): boolean {
  return hasDetailOwnedElsewhere(source, entry, readDetailOwners);
}

function entryToolHasAnotherSource(
  entry: AppServerThreadEntry,
  source: AppServerThreadEntry,
  sourceDetailOwners: DetailOwners,
): boolean {
  return hasDetailOwnedElsewhere(entry, source, sourceDetailOwners);
}

type DetailOwners = ReadonlyMap<string, ReadonlySet<AppServerThreadEntry>>;

/** Each activity detail id, mapped to the rows that hold it. */
function indexDetailOwners(entries: AppServerThreadEntry[]): DetailOwners {
  const owners = new Map<string, Set<AppServerThreadEntry>>();
  for (const entry of entries) {
    if (entry.type !== "activity") {
      continue;
    }
    for (const detail of entry.details) {
      const detailOwners = owners.get(detail.id);
      if (detailOwners) {
        detailOwners.add(entry);
      } else {
        owners.set(detail.id, new Set([entry]));
      }
    }
  }
  return owners;
}

/** Whether a detail of `row` is held by rows that do not include `expected`. */
function hasDetailOwnedElsewhere(
  row: AppServerThreadEntry,
  expected: AppServerThreadEntry,
  owners: DetailOwners,
): boolean {
  if (row.type !== "activity") {
    return false;
  }
  return row.details.some((detail) => {
    const detailOwners = owners.get(detail.id);
    return detailOwners !== undefined && !detailOwners.has(expected);
  });
}

type HydratedEntryOrderMatch = {
  entry: AppServerThreadEntry;
  hydrationIndex: number;
  sourceIndex?: number;
};

type MatchedHydratedEntry = HydratedEntryOrderMatch & {
  sourceIndex: number;
};

function reorderHydratedEntriesByKnownOrder(
  entries: AppServerThreadEntry[],
  sources: AppServerThreadEntry[],
  sourceByHydratedEntry: ReadonlyMap<
    AppServerThreadEntry,
    AppServerThreadEntry
  >,
): AppServerThreadEntry[] {
  if (entries.length < 2 || sources.length === 0) {
    return entries;
  }

  const sourceIndexes = new Map<AppServerThreadEntry, number>();
  sources.forEach((source, index) => {
    sourceIndexes.set(source, index);
  });
  const hydratedEntries: HydratedEntryOrderMatch[] = entries.map(
    (entry, hydrationIndex) => {
      // A turn total's place is the end of its turn, which the read already
      // knows. The live ledger only knows when the total arrived, often
      // before its turn's final reply, so it never orders one.
      const source = turnUsageEntryTurnId(entry) === undefined
        ? sourceByHydratedEntry.get(entry)
        : undefined;
      const sourceIndex = source ? sourceIndexes.get(source) : undefined;
      return {
        entry,
        hydrationIndex,
        ...(sourceIndex !== undefined ? { sourceIndex } : {}),
      };
    }
  );
  const matchedEntries = hydratedEntries.filter(
    (entry): entry is MatchedHydratedEntry => typeof entry.sourceIndex === "number"
  );
  if (matchedEntries.length < 2) {
    return entries;
  }

  // The read is the authority on which turn comes first. The live ledger can
  // only refine the order inside one turn: after a compaction drops the
  // loaded response, it can hold a later turn's rows ahead of earlier turns'
  // unpruned live rows, and a refill across turns then moves whole turns.
  const matchesByTurn = new Map<string | undefined, MatchedHydratedEntry[]>();
  for (const entry of matchedEntries) {
    const turnId = entry.entry.turn?.id;
    const turnMatches = matchesByTurn.get(turnId);
    if (turnMatches) {
      turnMatches.push(entry);
    } else {
      matchesByTurn.set(turnId, [entry]);
    }
  }
  let changed = false;
  for (const turnMatches of matchesByTurn.values()) {
    const sourceOrderAlreadyMatches = turnMatches.every(
      (entry, index) =>
        index === 0
        || turnMatches[index - 1]!.sourceIndex <= entry.sourceIndex
    );
    if (!sourceOrderAlreadyMatches) {
      changed = true;
      turnMatches.sort(
        (left, right) =>
          left.sourceIndex - right.sourceIndex
          || left.hydrationIndex - right.hydrationIndex
      );
    }
  }
  if (!changed) {
    return entries;
  }

  // Do not invent positions for newly hydrated entries. Refill only the slots
  // for entries the live ledger can identify, each from its own turn,
  // preserving their observed order.
  const nextMatchIndexByTurn = new Map<string | undefined, number>();
  return hydratedEntries.map((entry) => {
    if (entry.sourceIndex === undefined) {
      return entry.entry;
    }

    const turnId = entry.entry.turn?.id;
    const nextMatchIndex = nextMatchIndexByTurn.get(turnId) ?? 0;
    nextMatchIndexByTurn.set(turnId, nextMatchIndex + 1);
    return matchesByTurn.get(turnId)?.[nextMatchIndex]?.entry ?? entry.entry;
  });
}

function restoreActivityItemTimes(
  group: AppServerThreadActivityEntry,
  observed: AppServerThreadActivityEntry,
): AppServerThreadActivityEntry {
  if (group.details === observed.details) return group;
  let restored: AppServerThreadActivityDetail[] | undefined;
  for (const [index, detail] of group.details.entries()) {
    if (detail.startedAtMs !== undefined && (detail.completedAtMs !== undefined || detail.status === "in_progress")) continue;
    const previous = getActivityDetailIndex(observed).detailById.get(detail.id);
    if (!previous) continue;
    const start = detail.startedAtMs ?? previous.startedAtMs;
    const end = detail.completedAtMs ?? (detail.status === "in_progress" ? undefined : previous.completedAtMs);
    if (start !== detail.startedAtMs || end !== detail.completedAtMs) {
      restored ??= group.details.slice();
      restored[index] = { ...detail, startedAtMs: start, completedAtMs: end };
    }
  }
  if (!restored) return group;
  const times = summarizeActivityLifecycle(restored);
  return { ...group, details: restored, startedAtMs: times.startedAtMs, completedAtMs: times.completedAtMs };
}

/** An older history page can lack fields already observed on the same item. */
function withKnownItemMetadata<T extends AppServerThreadEntry | AppServerThreadMessage>(
  entry: T,
  observed: AppServerThreadEntry | AppServerThreadMessage,
): T {
  if (entry.id !== observed.id) return entry;
  const start = entry.startedAtMs === undefined ? observed.startedAtMs : undefined;
  const end = entry.completedAtMs === undefined ? observed.completedAtMs : undefined;
  const citation = "role" in entry && "role" in observed && entry.role === "assistant"
    && observed.role === "assistant" && entry.text === observed.text && !entry.memoryCitation
    ? observed.memoryCitation : undefined;
  if (start === undefined && end === undefined && !citation) return entry;
  return {
    ...entry,
    createdAt: entry.startedAtMs ?? start ?? entry.completedAtMs ?? end ?? entry.createdAt,
    ...(start !== undefined ? { startedAtMs: start } : {}),
    ...(end !== undefined ? { completedAtMs: end } : {}),
    ...(citation ? { memoryCitation: citation } : {}),
  };
}

function carryForwardTranscriptEntryOrder(
  response: AppServerReadThreadResponse,
  sources: AppServerThreadEntry[],
  liveSources: AppServerThreadEntry[] = []
): AppServerReadThreadResponse {
  if (sources.length === 0) {
    return response;
  }

  const exactSourcesById = new Map<string, AppServerThreadEntry>();
  const logicalSources: AppServerThreadEntry[] = [];
  for (const source of sources) {
    const sourceId = source.id;
    if (!exactSourcesById.has(sourceId)) {
      exactSourcesById.set(sourceId, source);
    }
    if (typeof source.createdAt === "number" || readRendererSequence(source) !== undefined) {
      logicalSources.push(source);
    }
  }
  let logicalSourceIndex: LogicalTranscriptMatchIndex | undefined;
  let readDetailOwners: DetailOwners | undefined;
  let sourceDetailOwners: DetailOwners | undefined;
  const getReadDetailOwners = (): DetailOwners => {
    readDetailOwners ??= indexDetailOwners(response.replay.entries);
    return readDetailOwners;
  };
  const getSourceDetailOwners = (): DetailOwners => {
    sourceDetailOwners ??= indexDetailOwners(logicalSources);
    return sourceDetailOwners;
  };
  const getLogicalContext = () => {
    logicalSourceIndex ??= createLogicalTranscriptMatchIndex(logicalSources);
    return {
      logicalSourceIndex,
      readDetailOwners: getReadDetailOwners(),
      sourceDetailOwners: getSourceDetailOwners(),
    };
  };
  const sourceByHydratedEntry = new Map<
    AppServerThreadEntry,
    AppServerThreadEntry
  >();
  const matchedSources = response.replay.entries.map((entry) =>
    findUniqueTranscriptOrderSource(
      entry,
      exactSourcesById,
      getLogicalContext,
    )
  );
  const claimsBySource = new Map<AppServerThreadEntry, number>();
  for (const source of matchedSources) {
    if (source) {
      claimsBySource.set(source, (claimsBySource.get(source) ?? 0) + 1);
    }
  }
  const liveToolSequenceForEntry = (entry: AppServerThreadEntry): number | undefined => {
    if (entry.type !== "activity" || entry.details.length === 0) {
      return undefined;
    }
    const ownersByDetailId = getSourceDetailOwners();
    let sequence: number | undefined;
    for (const detail of entry.details) {
      const parentId = hasOpaqueCommandId(detail) ? detail.id : detail.id.replace(/-\d+$/, "");
      const owners =
        ownersByDetailId.get(detail.id)
        ?? (parentId !== detail.id ? ownersByDetailId.get(parentId) : undefined);
      if (!owners) {
        return undefined;
      }
      let detailSequence: number | undefined;
      for (const owner of owners) {
        if (
          owner.type !== "activity"
          || !owner.id.startsWith("live-tools-")
          || !sameTurnOrUnknown(entry, owner)
        ) {
          continue;
        }
        const ownerSequence = readRendererSequence(owner);
        if (typeof ownerSequence === "number") {
          detailSequence =
            detailSequence === undefined
              ? ownerSequence
              : Math.min(detailSequence, ownerSequence);
        }
      }
      if (detailSequence === undefined) {
        return undefined;
      }
      sequence =
        sequence === undefined ? detailSequence : Math.min(sequence, detailSequence);
    }
    return sequence;
  };
  let changed = false;
  let entries = response.replay.entries.map((entry, index) => {
    const source = matchedSources[index];
    // One live row stands for one read row. When a turn repeats a command,
    // several read rows match the same live row by content; none of them
    // can take its time or place. However, when one live-tools bucket coalesced
    // several distinct tool calls that replay splits into separate activities,
    // each replayed activity still inherits that bucket's rendererSequence so
    // later live rows stay after it.
    if (
      !source
      || (source.id !== entry.id && (claimsBySource.get(source) ?? 0) > 1)
    ) {
      const bucketSequence = liveToolSequenceForEntry(entry);
      if (
        bucketSequence !== undefined
        && bucketSequence !== readRendererSequence(entry)
      ) {
        changed = true;
        return withRendererSequence(entry, bucketSequence);
      }
      return entry;
    }

    // A group keeps its first item's ID as membership changes. Carry forward
    // the dates of matching details, never a previous group's completion.
    const hydrated = entry.type === "activity" && source.type === "activity" && entry.id === source.id
      && !entry.hookPrompt && (entry.id.startsWith("activity-") || entry.id.startsWith("live-tools-"))
      ? restoreActivityItemTimes(entry, source)
      : withKnownItemMetadata(entry, source);
    if (hydrated !== entry) {
      changed = true;
      entry = hydrated;
    }
    // A read that began before main persisted an injected-message origin can
    // resolve after the live item/completed event. Keep that richer live
    // provenance instead of letting the stale response downgrade it to User.
    const origin =
      entry.type === "message"
      && source.type === "message"
      && !entry.origin
      && source.origin
        ? source.origin
        : undefined;
    const steered =
      entry.type === "message"
      && source.type === "message"
      && !isSteeredMessage(entry)
      && isSteeredMessage(source);
    const turn = source.turn && !entry.turn
      ? source.turn
      : entry.turn
        && typeof entry.turn.rootTurnId !== "string"
        && (typeof source.turn?.rootTurnId === "string"
          || (entry.turn.rootTurnId === undefined && source.turn?.rootTurnId !== undefined))
        ? { ...entry.turn, rootTurnId: source.turn.rootTurnId }
        : undefined;
    const createdAt =
      entry.startedAtMs === undefined && entry.completedAtMs === undefined
      && typeof source.createdAt === "number" && source.createdAt !== entry.createdAt
        ? source.createdAt
        : undefined;
    // Acknowledging a live row must keep its observed position. A later
    // redelivery reuses this sequence instead of placing the row after newer
    // optimistic work that the read has not acknowledged yet.
    const sequence = readRendererSequence(source);
    if (
      !origin && !steered && !turn && createdAt === undefined
      && (sequence === undefined || sequence === readRendererSequence(entry))
    ) {
      sourceByHydratedEntry.set(entry, source);
      return entry;
    }

    changed = true;
    let hydratedEntry = {
      ...entry,
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(turn ? { turn } : {}),
      ...(origin ? { origin } : {}),
      ...(steered ? ({ steered: true } satisfies SteeredMessageMarker) : {}),
    };
    if (sequence !== undefined) {
      hydratedEntry = withRendererSequence(hydratedEntry, sequence);
    }
    sourceByHydratedEntry.set(hydratedEntry, source);
    return hydratedEntry;
  });
  const reorderedEntries = reorderHydratedEntriesByKnownOrder(
    entries,
    sources,
    sourceByHydratedEntry,
  );
  if (reorderedEntries !== entries) {
    changed = true;
    entries = reorderedEntries;
  }

  const entriesByMessageId = new Map(
    entries
      .filter(
        (entry): entry is AppServerThreadMessageEntry => entry.type === "message"
      )
      .map((entry) => [entry.id, entry] as const)
  );
  const messages = response.replay.messages.map((message) => {
    const entry = entriesByMessageId.get(message.id);
    const hydrated = entry ? withKnownItemMetadata(message, entry) : message;
    if (hydrated !== message) {
      changed = true;
      message = hydrated;
    }
    const origin = !message.origin ? entry?.origin : undefined;
    const createdAt = entry?.createdAt;
    const steered = !isSteeredMessage(message) && Boolean(entry && isSteeredMessage(entry));
    const sequence = entry ? readRendererSequence(entry) : undefined;
    const sequenceChanged =
      sequence !== undefined && sequence !== readRendererSequence(message);
    if (
      !origin
      && !steered
      && !sequenceChanged
      && (createdAt === undefined || createdAt === message.createdAt)
    ) {
      return message;
    }

    changed = true;
    const hydratedMessage: AppServerThreadMessage = {
      ...message,
      ...(origin ? { origin } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(steered ? ({ steered: true } satisfies SteeredMessageMarker) : {}),
    };
    return sequence !== undefined
      ? withRendererSequence(hydratedMessage, sequence)
      : hydratedMessage;
  });

  const freshCurrentTurnId = latestTranscriptTurnId(response.replay.entries);
  const durableDiffSources = (
    freshCurrentTurnId ? sources : liveSources
  ).filter(
    (source): source is AppServerThreadActivityEntry =>
      isDurableDiffActivity(source) &&
      (!freshCurrentTurnId || source.turn?.id === freshCurrentTurnId)
  );
  const currentDurableDiffTurnId = durableDiffSources
    .map((source) => source.turn?.id)
    .findLast((turnId): turnId is string => Boolean(turnId));
  const latestDurableDiffSource = durableDiffSources.at(-1);

  for (const source of durableDiffSources) {
    if (currentDurableDiffTurnId) {
      if (source.turn?.id !== currentDurableDiffTurnId) {
        continue;
      }
    } else if (source !== latestDurableDiffSource) {
      continue;
    }

    const alreadyHydrated = entries.some(
      (entry): entry is AppServerThreadActivityEntry =>
        entry.type === "activity" && activityEntriesMatch(entry, source)
    );
    if (alreadyHydrated) {
      continue;
    }

    const pendingSource = source.id.startsWith("live-tools-")
      ? retainUnreplayedLiveToolDetails(source, getReadDetailOwners())
      : source;
    if (!pendingSource) continue;

    changed = true;
    entries = mergeTranscriptEntries(entries, [pendingSource]);
  }

  const durableMonitorUsageSources = sources.filter(isDurableMonitorUsageActivity);
  for (const source of durableMonitorUsageSources) {
    const alreadyHydrated = entries.some(
      (entry): entry is AppServerThreadActivityEntry =>
        entry.type === "activity" && activityEntriesMatch(entry, source)
    );
    if (alreadyHydrated) {
      continue;
    }

    changed = true;
    entries = mergeTranscriptEntries(entries, [source]);
  }

  const anchoredEntries = anchorTurnUsageEntries(entries);
  if (anchoredEntries !== entries) {
    changed = true;
    entries = anchoredEntries;
  }

  const responseWithOrderedEntries = changed
    ? {
        ...response,
        replay: {
          ...response.replay,
          entries,
          messages,
        },
      }
    : response;

  return (
    mergeImagePartsIntoResponse(responseWithOrderedEntries, sources) ??
    responseWithOrderedEntries
  );
}

function latestTranscriptTurnId(entries: AppServerThreadEntry[]): string | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const turnId = entries[index]?.turn?.id;
    if (turnId) {
      return turnId;
    }
  }

  return undefined;
}

/** One live tool row can be acknowledged by several independent replay calls. */
function retainUnreplayedLiveToolDetails(
  source: AppServerThreadActivityEntry,
  readDetailOwners: DetailOwners,
): AppServerThreadActivityEntry | undefined {
  const details = source.details.filter((detail) => {
    const expandedId = firstReplayDetailId(detail);
    const isAcknowledgedByOwner = (owner: AppServerThreadEntry): boolean => {
      if (owner.type !== "activity" || owner.turn?.id !== source.turn?.id) {
        return false;
      }
      const { detailById } = getActivityDetailIndex(owner);
      const replayed = detailById.get(detail.id) ?? detailById.get(expandedId);
      if (!replayed) {
        return false;
      }
      return hasTranscriptFileDiff(detail)
        ? hasTranscriptFileDiff(replayed)
        : isReplayDetailTerminal(owner, replayed);
    };
    const exactOwners = readDetailOwners.get(detail.id);
    if (exactOwners) {
      for (const owner of exactOwners) {
        if (isAcknowledgedByOwner(owner)) {
          return false;
        }
      }
    }
    const expandedOwners = readDetailOwners.get(expandedId);
    if (expandedOwners) {
      for (const owner of expandedOwners) {
        if (isAcknowledgedByOwner(owner)) {
          return false;
        }
      }
    }
    return true;
  });
  if (details.length === source.details.length) return source;
  if (details.length === 0) return undefined;
  return {
    ...source,
    details,
    summary: summarizeLiveActivity(details),
    ...summarizeActivityLifecycle(details),
  };
}

function isDurableDiffActivity(
  entry: AppServerThreadEntry
): entry is AppServerThreadActivityEntry {
  return (
    entry.type === "activity" &&
    entry.details.some((detail) => Boolean(detail.fileDiff?.diff))
  );
}

function optimisticMessageEntries(
  optimisticEntries: AppServerThreadEntry[]
): AppServerThreadMessageEntry[] {
  return optimisticEntries.filter(
    (entry): entry is AppServerThreadMessageEntry => entry.type === "message"
  );
}

function hasHydratedTranscriptContent(session: ThreadSessionEntry): boolean {
  return Boolean(
    session.response?.replay.entries.length ||
      session.optimisticEntries.length ||
      session.retainedLiveEntryCount ||
      session.pendingAssistantMessage ||
      session.pendingMcpInteraction ||
      session.pendingRequest ||
      session.pendingUserInput
  );
}

function isLiveOptimisticEntry(entry: AppServerThreadEntry): boolean {
  if (entry.type === "message") {
    return true;
  }

  if (entry.type === "activity" && entry.status !== "in_progress") {
    return false;
  }

  if (entry.type === "reasoning") {
    return entry.status === "in_progress";
  }

  if (entry.turn?.status) {
    return entry.turn.status === "in_progress";
  }

  if (entry.type === "activity") {
    return entry.status === "in_progress";
  }

  if (entry.type === "review") {
    return true;
  }

  return false;
}

function summarizeOptimisticEntryReason(
  entry: AppServerThreadEntry
): ThinkingStateReason {
  return {
    entryId: entry.id,
    entryStatus: "status" in entry ? entry.status : undefined,
    entryType: entry.type,
    kind: "liveOptimisticEntry",
    turnId: entry.turn?.id,
    turnStatus: entry.turn?.status,
  };
}

function describeThinkingState(session: ThreadSessionEntry): ThinkingStateReason[] {
  const reasons: ThinkingStateReason[] = [];

  if (session.backendReportedActive) {
    reasons.push({ kind: "backendActive" });
  }

  if (session.activeTurnId) {
    reasons.push({
      kind: "activeTurn",
      turnId: session.activeTurnId,
    });
  }

  if (session.pendingStatusText) {
    reasons.push({ kind: "pendingStatus" });
  }

  if (session.pendingAssistantMessage) {
    reasons.push({
      entryId: session.pendingAssistantMessage.id,
      kind: "pendingAssistantMessage",
      turnId: session.pendingAssistantMessage.turn?.id,
      turnStatus: session.pendingAssistantMessage.turn?.status,
    });
  }

  if (session.transientMessage) {
    reasons.push({
      entryId: session.transientMessage.id,
      kind: "transientMessage",
      turnId: session.transientMessage.turn?.id,
      turnStatus: session.transientMessage.turn?.status,
    });
  }

  if (session.pendingMcpInteraction) {
    reasons.push({ kind: "pendingMcpInteraction" });
  }

  if (session.pendingRequest) {
    reasons.push({
      kind: "pendingRequest",
      turnId: session.pendingRequest.params.turnId ?? undefined,
    });
  }

  if (session.pendingUserInput) {
    reasons.push({ kind: "pendingUserInput" });
  }

  if (session.expectOwnUpdate) {
    // A review card can survive its turn while replay catches up, and a
    // local header may never match the owner's label. The review submission
    // and the active turn own the busy state.
    reasons.push(
      ...session.optimisticEntries
        .filter((entry) => entry.type !== "review" && isLiveOptimisticEntry(entry))
        .map(summarizeOptimisticEntryReason)
    );
  }

  return reasons;
}

function hasThinkingState(session: ThreadSessionEntry): boolean {
  return Boolean(session.pendingReviewSubmissions) || describeThinkingState(session).length > 0;
}

function summarizeOptimisticEntries(
  entries: AppServerThreadEntry[]
): Array<{
  entryStatus?: string;
  id: string;
  turnId?: string;
  turnStatus?: string;
  type: AppServerThreadEntry["type"];
}> {
  return entries.map((entry) => ({
    id: entry.id,
    type: entry.type,
    entryStatus: "status" in entry ? entry.status : undefined,
    turnId: entry.turn?.id,
    turnStatus: entry.turn?.status,
  }));
}

function readResponseThreadStatus(
  response: AppServerReadThreadResponse
): AppServerReadThreadResponse["threadStatus"] {
  return response.threadStatus ?? response.replay.threadStatus;
}

function isInactiveThreadStatus(status: unknown): boolean {
  return status === "idle" || status === "notLoaded";
}

function responseHasInProgressTurn(
  response: AppServerReadThreadResponse,
  turnId: string | undefined
): boolean {
  if (!turnId) {
    return false;
  }

  const turnEntries = response.replay.entries.filter(
    (entry) => entry.turn?.id === turnId
  );
  if (turnEntries.some((entry) => isCompletedTurnMetadata(entry.turn))) {
    return false;
  }

  return turnEntries.some((entry) => entry.turn?.status === "in_progress");
}

function readTrailingInProgressTurn(
  response: AppServerReadThreadResponse
): { id: string; startedAt?: number } | undefined {
  const entries = response.replay.entries;
  let trailingTurnId: string | undefined;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const turn = entries[index]?.turn;
    if (turn) {
      trailingTurnId = turn.id;
      break;
    }
  }
  if (!trailingTurnId) {
    return undefined;
  }

  const turnEntries = entries.filter(
    (entry) => entry.turn?.id === trailingTurnId
  );
  if (turnEntries.some((entry) => isCompletedTurnMetadata(entry.turn))) {
    return undefined;
  }
  if (!turnEntries.some((entry) => entry.turn?.status === "in_progress")) {
    return undefined;
  }

  const rootTurnId = turnEntries.find(
    (entry) => typeof entry.turn?.rootTurnId === "string",
  )?.turn?.rootTurnId;
  const startedAtCandidates = entries
    .filter(
      (entry) =>
        entry.turn?.id === trailingTurnId
        || (typeof rootTurnId === "string" && entry.turn?.id === rootTurnId),
    )
    .map((entry) => entry.turn?.startedAt)
    .filter((value): value is number => typeof value === "number");
  return {
    id: trailingTurnId,
    ...(startedAtCandidates.length > 0
      ? { startedAt: Math.min(...startedAtCandidates) }
      : {}),
  };
}

function responseHasCompletedTurn(
  response: AppServerReadThreadResponse,
  turnId: string | undefined
): boolean {
  if (!turnId) {
    return false;
  }

  return response.replay.entries.some(
    (entry) =>
      entry.turn?.id === turnId
      && isCompletedTurnMetadata(entry.turn)
  );
}

function sessionHasInProgressReviewTurn(
  session: ThreadSessionEntry,
  turnId: string | undefined
): boolean {
  if (!turnId) {
    return false;
  }

  const reviewEntries = [
    ...(session.response?.replay.entries ?? []),
    ...session.optimisticEntries,
  ].filter(
    (entry) =>
      entry.type === "review"
      && entry.turn?.id === turnId
  );
  if (reviewEntries.some((entry) => isCompletedTurnMetadata(entry.turn))) {
    return false;
  }

  return reviewEntries.some((entry) => entry.turn?.status === "in_progress");
}

function normalizeNotificationTimestamp(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return value < 1_000_000_000_000 ? value * 1_000 : value;
}

function normalizeNotificationDuration(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readNotificationTurnId(notification: {
  params: Record<string, unknown>;
}): string | undefined {
  return typeof notification.params.turnId === "string"
    ? notification.params.turnId
    : undefined;
}

function readFiniteNumber(record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function findFirstNestedValue(value: unknown, keys: string[]): unknown {
  const record = readRecord(value);
  if (!record) {
    return undefined;
  }

  for (const key of keys) {
    if (record[key] !== undefined) {
      return record[key];
    }
  }

  for (const child of Object.values(record)) {
    const nested = findFirstNestedValue(child, keys);
    if (nested !== undefined) {
      return nested;
    }
  }

  return undefined;
}

function readStringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function resolveTokenUsageModel(params: {
  backend: AppServerBackendKind;
  notificationParams: Extract<
    AppServerNotification,
    { method: "thread/tokenUsage/updated" }
  >["params"];
  thread?: NavigationThreadSummary;
  threadId: string;
}): string | undefined {
  return (
    readStringValue(params.notificationParams.model) ??
    readStringValue(
      findFirstNestedValue(params.notificationParams.tokenUsage, [
        "model",
        "modelId",
        "model_id",
      ])
    ) ??
    (params.thread?.source === params.backend && params.thread.id === params.threadId
      ? params.thread.model
      : undefined)
  );
}

function resolveTokenUsageServiceTier(params: {
  backend: AppServerBackendKind;
  notificationParams: Extract<
    AppServerNotification,
    { method: "thread/tokenUsage/updated" }
  >["params"];
  thread?: NavigationThreadSummary;
  threadId: string;
}): string | undefined {
  return (
    readStringValue(
      findFirstNestedValue(params.notificationParams.tokenUsage, [
        "serviceTier",
        "service_tier",
      ])
    ) ??
    (params.thread?.source === params.backend && params.thread.id === params.threadId
      ? params.thread.serviceTier
      : undefined)
  );
}

function resolveTokenUsageFastMode(params: {
  backend: AppServerBackendKind;
  notificationParams: Extract<
    AppServerNotification,
    { method: "thread/tokenUsage/updated" }
  >["params"];
  thread?: NavigationThreadSummary;
  threadId: string;
}): boolean | undefined {
  const tokenUsageFastMode = findFirstNestedValue(params.notificationParams.tokenUsage, [
    "fastMode",
    "fast_mode",
  ]);
  if (typeof tokenUsageFastMode === "boolean") {
    return tokenUsageFastMode;
  }

  return params.thread?.source === params.backend && params.thread.id === params.threadId
    ? params.thread.fastMode
    : undefined;
}

function readTokenBreakdown(record: Record<string, unknown>): TokenUsageBreakdown | undefined {
  const explicitTotal = readFiniteNumber(record, ["totalTokens", "total_tokens"]);
  const inputTokens = readFiniteNumber(record, ["inputTokens", "input_tokens"]);
  const cachedInputTokens = readFiniteNumber(record, [
    "cachedInputTokens",
    "cached_input_tokens",
  ]);
  const outputTokens = readFiniteNumber(record, ["outputTokens", "output_tokens"]);
  const reasoningOutputTokens = readFiniteNumber(record, [
    "reasoningOutputTokens",
    "reasoning_output_tokens",
  ]);
  const derivedTotal =
    (inputTokens ?? 0) + (outputTokens ?? 0) + (reasoningOutputTokens ?? 0);
  const totalTokens = explicitTotal ?? (derivedTotal > 0 ? derivedTotal : undefined);

  if (
    totalTokens === undefined &&
    inputTokens === undefined &&
    cachedInputTokens === undefined &&
    outputTokens === undefined &&
    reasoningOutputTokens === undefined
  ) {
    return undefined;
  }

  return {
    cachedInputTokens,
    inputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
  };
}

type TokenUsageRecords = {
  currentUsage?: TokenUsageBreakdown;
  latestUsage?: TokenUsageBreakdown;
  totalUsage?: TokenUsageBreakdown;
};

function readTokenUsageRecords(tokenUsage: unknown): TokenUsageRecords | undefined {
  const root =
    readRecord(findFirstNestedValue(tokenUsage, ["tokenUsage", "token_usage", "info"])) ??
    readRecord(tokenUsage);
  if (!root) {
    return undefined;
  }

  const latestUsageRecord =
    readRecord(findFirstNestedValue(root, ["last", "last_token_usage"])) ??
    readRecord(root.last) ??
    readRecord(root.last_token_usage);
  const totalUsageRecord =
    readRecord(findFirstNestedValue(root, ["total", "total_token_usage"])) ??
    readRecord(root.total) ??
    readRecord(root.total_token_usage);
  const latestUsage = latestUsageRecord ? readTokenBreakdown(latestUsageRecord) : undefined;
  const totalUsage = totalUsageRecord ? readTokenBreakdown(totalUsageRecord) : undefined;
  const currentUsage = latestUsage ?? totalUsage;

  if (!currentUsage && !latestUsage && !totalUsage) {
    return undefined;
  }

  return {
    currentUsage,
    latestUsage,
    totalUsage,
  };
}

function tokenBreakdownFromContextCumulative(
  contextWindow: ThreadContextWindowState | undefined
): TokenUsageBreakdown | undefined {
  if (typeof contextWindow?.cumulativeTotalTokens !== "number") {
    return undefined;
  }

  return {
    cachedInputTokens: contextWindow.cumulativeCachedInputTokens,
    inputTokens: contextWindow.cumulativeInputTokens,
    outputTokens: contextWindow.cumulativeOutputTokens,
    reasoningOutputTokens: contextWindow.cumulativeReasoningOutputTokens,
    totalTokens: contextWindow.cumulativeTotalTokens,
  };
}

function subtractTokenBreakdowns(
  total: TokenUsageBreakdown,
  baseline: TokenUsageBreakdown
): TokenUsageBreakdown | undefined {
  const result: TokenUsageBreakdown = {
    cachedInputTokens: subtractTokenField(total.cachedInputTokens, baseline.cachedInputTokens),
    inputTokens: subtractTokenField(total.inputTokens, baseline.inputTokens),
    outputTokens: subtractTokenField(total.outputTokens, baseline.outputTokens),
    reasoningOutputTokens: subtractTokenField(
      total.reasoningOutputTokens,
      baseline.reasoningOutputTokens
    ),
    totalTokens: subtractTokenField(total.totalTokens, baseline.totalTokens),
  };

  return hasTokenBreakdownValue(result) ? result : undefined;
}

function subtractTokenField(
  total: number | undefined,
  baseline: number | undefined
): number | undefined {
  if (typeof total !== "number" || typeof baseline !== "number") {
    return undefined;
  }
  return Math.max(0, total - baseline);
}

function addTokenBreakdowns(
  first: TokenUsageBreakdown,
  second: TokenUsageBreakdown,
): TokenUsageBreakdown | undefined {
  const addField = (
    firstValue: number | undefined,
    secondValue: number | undefined,
  ): number | undefined => {
    if (typeof firstValue !== "number" && typeof secondValue !== "number") {
      return undefined;
    }
    return (firstValue ?? 0) + (secondValue ?? 0);
  };
  const result: TokenUsageBreakdown = {
    cachedInputTokens: addField(
      first.cachedInputTokens,
      second.cachedInputTokens,
    ),
    inputTokens: addField(first.inputTokens, second.inputTokens),
    outputTokens: addField(first.outputTokens, second.outputTokens),
    reasoningOutputTokens: addField(
      first.reasoningOutputTokens,
      second.reasoningOutputTokens,
    ),
    totalTokens: addField(first.totalTokens, second.totalTokens),
  };
  return hasTokenBreakdownValue(result) ? result : undefined;
}

function tokenBreakdownsEqual(
  first: TokenUsageBreakdown | undefined,
  second: TokenUsageBreakdown | undefined,
): boolean {
  if (!first || !second) {
    return false;
  }
  return (
    first.cachedInputTokens === second.cachedInputTokens
    && first.inputTokens === second.inputTokens
    && first.outputTokens === second.outputTokens
    && first.reasoningOutputTokens === second.reasoningOutputTokens
    && first.totalTokens === second.totalTokens
  );
}

function hasTokenBreakdownValue(tokens: TokenUsageBreakdown): boolean {
  return (
    typeof tokens.cachedInputTokens === "number" ||
    typeof tokens.inputTokens === "number" ||
    typeof tokens.outputTokens === "number" ||
    typeof tokens.reasoningOutputTokens === "number" ||
    typeof tokens.totalTokens === "number"
  );
}

function tokenUsagePayloadFromBreakdown(tokens: TokenUsageBreakdown): {
  total: Record<string, number>;
} {
  const total: Record<string, number> = {};
  if (typeof tokens.inputTokens === "number") total.inputTokens = tokens.inputTokens;
  if (typeof tokens.cachedInputTokens === "number") {
    total.cachedInputTokens = tokens.cachedInputTokens;
  }
  if (typeof tokens.outputTokens === "number") total.outputTokens = tokens.outputTokens;
  if (typeof tokens.reasoningOutputTokens === "number") {
    total.reasoningOutputTokens = tokens.reasoningOutputTokens;
  }
  if (typeof tokens.totalTokens === "number") total.totalTokens = tokens.totalTokens;

  return { total };
}

function deriveTurnUsageBaseline(params: {
  contextWindow?: ThreadContextWindowState;
  latestUsage?: TokenUsageBreakdown;
  totalUsage: TokenUsageBreakdown;
}): TokenUsageBreakdown | undefined {
  const previousCumulative = tokenBreakdownFromContextCumulative(params.contextWindow);
  if (previousCumulative) {
    return previousCumulative;
  }

  return params.latestUsage
    ? subtractTokenBreakdowns(params.totalUsage, params.latestUsage)
    : undefined;
}

function buildPendingTurnUsage(params: {
  reportsTurnTotal?: boolean;
  appendLatestUsage?: boolean;
  contextWindow?: ThreadContextWindowState;
  existing?: TurnUsageAccumulator;
  fastMode?: boolean;
  model?: string;
  pricingAt: number;
  serviceTier?: string;
  tokenUsage: unknown;
  turn?: AppServerThreadTurnMetadata;
}): {
  accumulator?: TurnUsageAccumulator;
  entry?: AppServerThreadActivityEntry;
} {
  const turnId = params.turn?.id;
  const usageRecords = readTokenUsageRecords(params.tokenUsage);
  const totalUsage = usageRecords?.totalUsage;
  if (!turnId || !usageRecords) {
    return {};
  }
  if (!totalUsage && !params.appendLatestUsage && !params.reportsTurnTotal) {
    return {};
  }

  const existing = params.existing?.turnId === turnId ? params.existing : undefined;
  const baseline =
    existing?.baseline ??
    (totalUsage
      ? deriveTurnUsageBaseline({
          contextWindow: params.contextWindow,
          latestUsage: usageRecords.latestUsage,
          totalUsage,
        })
      : undefined);
  const turnUsage = totalUsage
    ? baseline
      ? subtractTokenBreakdowns(totalUsage, baseline)
      : usageRecords.latestUsage ?? totalUsage
    : params.appendLatestUsage && existing?.usage && usageRecords.latestUsage
      ? tokenBreakdownsEqual(existing.latestUsage, usageRecords.latestUsage)
        ? existing.usage
        : addTokenBreakdowns(existing.usage, usageRecords.latestUsage)
      : usageRecords.latestUsage ?? usageRecords.currentUsage;
  const accumulator: TurnUsageAccumulator = {
    turnId,
    ...(baseline ? { baseline } : {}),
    ...(usageRecords.latestUsage ? { latestUsage: usageRecords.latestUsage } : {}),
    ...(turnUsage ? { usage: turnUsage } : existing?.usage ? { usage: existing.usage } : {}),
  };
  const entry = turnUsage
    ? buildTokenUsageActivityEntry({
        fastMode: params.fastMode,
        id: `live-turn-usage-${turnId}`,
        model: params.model,
        pricingAt: params.pricingAt,
        serviceTier: params.serviceTier,
        summaryPrefix: "Turn usage",
        tokenUsage: tokenUsagePayloadFromBreakdown(turnUsage),
        turn: params.turn,
      })
    : undefined;

  return {
    accumulator,
    ...(entry ? { entry } : {}),
  };
}

/**
 * The fill fields every context indicator needs: how many tokens are in
 * context against the window size. Token breakdowns are layered on top by the
 * caller when a provider reports them.
 */
function contextWindowFill(
  totalTokens: number,
  modelContextWindow: number
): Pick<
  ThreadContextWindowState,
  | "modelContextWindow"
  | "remainingPercent"
  | "remainingTokens"
  | "totalTokens"
  | "usedPercent"
> {
  const rawUsedPercent = (totalTokens / modelContextWindow) * 100;
  const remainingTokens = Math.max(0, modelContextWindow - totalTokens);
  return {
    modelContextWindow,
    remainingPercent: Math.max(
      0,
      Math.min(100, (remainingTokens / modelContextWindow) * 100)
    ),
    remainingTokens,
    totalTokens,
    usedPercent: Math.max(0, Math.min(100, rawUsedPercent)),
  };
}

function readContextWindowCost(
  value: unknown,
): { amount: number; currency: string } | undefined {
  const record = readRecord(value);
  if (!record) return undefined;
  const amount = record.amount;
  const currency = typeof record.currency === "string" ? record.currency.trim() : "";
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 || !currency) {
    return undefined;
  }
  return { amount, currency };
}

function readContextWindowFill(reading: unknown): ThreadContextWindowState | undefined {
  const record = readRecord(reading);
  if (!record) return undefined;
  const { usedTokens, modelContextWindow } = record;
  if (typeof usedTokens !== "number" || !Number.isFinite(usedTokens) || usedTokens < 0
    || typeof modelContextWindow !== "number" || !Number.isFinite(modelContextWindow) || modelContextWindow <= 0) return undefined;
  const cost = readContextWindowCost(record.cost);
  return {
    ...contextWindowFill(usedTokens, modelContextWindow),
    ...(cost ? { cost } : {}),
  };
}

function normalizeThreadContextWindowState(
  tokenUsage: unknown
): ThreadContextWindowState | undefined {
  const usageRecords = readTokenUsageRecords(tokenUsage);
  const currentUsage = usageRecords?.currentUsage;
  const totalUsage = usageRecords?.totalUsage;
  const root =
    readRecord(findFirstNestedValue(tokenUsage, ["tokenUsage", "token_usage", "info"])) ??
    readRecord(tokenUsage);
  if (!root) {
    return undefined;
  }
  const nestedModelContextWindow = findFirstNestedValue(root, [
    "modelContextWindow",
    "model_context_window",
  ]);
  const modelContextWindow =
    readFiniteNumber(root, ["modelContextWindow", "model_context_window"]) ??
    (typeof nestedModelContextWindow === "number" && Number.isFinite(nestedModelContextWindow)
      ? nestedModelContextWindow
      : undefined);
  const totalTokens = currentUsage?.totalTokens;

  if (!currentUsage || !modelContextWindow || modelContextWindow <= 0 || totalTokens === undefined) {
    return undefined;
  }

  const hasDistinctCumulativeUsage =
    totalUsage?.totalTokens !== undefined && totalUsage.totalTokens !== totalTokens;

  return {
    cachedInputTokens: currentUsage.cachedInputTokens,
    cumulativeCachedInputTokens: hasDistinctCumulativeUsage
      ? totalUsage.cachedInputTokens
      : undefined,
    cumulativeInputTokens: hasDistinctCumulativeUsage ? totalUsage.inputTokens : undefined,
    cumulativeOutputTokens: hasDistinctCumulativeUsage
      ? totalUsage.outputTokens
      : undefined,
    cumulativeReasoningOutputTokens: hasDistinctCumulativeUsage
      ? totalUsage.reasoningOutputTokens
      : undefined,
    cumulativeTotalTokens: hasDistinctCumulativeUsage ? totalUsage.totalTokens : undefined,
    inputTokens: currentUsage.inputTokens,
    outputTokens: currentUsage.outputTokens,
    reasoningOutputTokens: currentUsage.reasoningOutputTokens,
    ...contextWindowFill(totalTokens, modelContextWindow),
  };
}

function isContextCompactionItemNotification(
  notification: AppServerNotification
): boolean {
  if (notification.method !== "item/started" && notification.method !== "item/completed") {
    return false;
  }
  const item =
    typeof notification.params.item === "object" &&
    notification.params.item !== null &&
    !Array.isArray(notification.params.item)
      ? notification.params.item as Record<string, unknown>
      : undefined;
  const itemType = typeof item?.type === "string" ? item.type : undefined;
  return itemType?.replace(/[-_\s]/g, "").toLowerCase() === "contextcompaction";
}

function buildTurnMetadata(params: {
  fallbackId?: string;
  fallbackRootTurnId?: string | null;
  fallbackStartedAt?: number;
  fallbackStatus?: AppServerThreadTurnMetadata["status"];
  turn?: {
    id?: unknown;
    rootTurnId?: unknown;
    status?: unknown;
    startedAt?: unknown;
    completedAt?: unknown;
    durationMs?: unknown;
  };
}): AppServerThreadTurnMetadata | undefined {
  const id =
    typeof params.turn?.id === "string" && params.turn.id.trim()
      ? params.turn.id
      : params.fallbackId;
  if (!id) {
    return undefined;
  }

  const status =
    params.turn?.status === "in_progress" ||
    params.turn?.status === "inProgress" ||
    params.turn?.status === "completed" ||
    params.turn?.status === "failed" ||
    params.turn?.status === "cancelled" ||
    params.turn?.status === "interrupted"
      ? params.turn.status === "inProgress"
        ? "in_progress"
        : params.turn.status
      : params.fallbackStatus;
  const rootTurnId =
    typeof params.turn?.rootTurnId === "string"
      ? params.turn.rootTurnId
      : typeof params.fallbackRootTurnId === "string"
        ? params.fallbackRootTurnId
        : params.turn?.rootTurnId === null || params.fallbackRootTurnId === null
          ? null
          : undefined;
  const startedAt =
    normalizeNotificationTimestamp(params.turn?.startedAt) ?? params.fallbackStartedAt;
  const completedAt = normalizeNotificationTimestamp(params.turn?.completedAt);
  const durationMs = normalizeNotificationDuration(params.turn?.durationMs);

  return {
    id,
    ...(status ? { status } : {}),
    ...(rootTurnId !== undefined ? { rootTurnId } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(completedAt ? { completedAt } : {}),
    ...(typeof durationMs === "number" ? { durationMs } : {}),
  };
}

function mergeKnownTurnMetadata(params: {
  knownTurn?: AppServerThreadTurnMetadata;
  turn?: AppServerThreadTurnMetadata;
}): AppServerThreadTurnMetadata | undefined {
  const id = params.turn?.id ?? params.knownTurn?.id;
  if (!id) {
    return undefined;
  }
  const rootTurnId =
    typeof params.turn?.rootTurnId === "string"
      ? params.turn.rootTurnId
      : typeof params.knownTurn?.rootTurnId === "string"
        ? params.knownTurn.rootTurnId
        : params.turn?.rootTurnId ?? params.knownTurn?.rootTurnId;

  return {
    id,
    ...(params.turn?.status ?? params.knownTurn?.status
      ? { status: params.turn?.status ?? params.knownTurn?.status }
      : {}),
    ...(rootTurnId !== undefined ? { rootTurnId } : {}),
    ...(typeof (params.turn?.startedAt ?? params.knownTurn?.startedAt) === "number"
      ? { startedAt: params.turn?.startedAt ?? params.knownTurn?.startedAt }
      : {}),
    ...(typeof (params.turn?.completedAt ?? params.knownTurn?.completedAt) === "number"
      ? { completedAt: params.turn?.completedAt ?? params.knownTurn?.completedAt }
      : {}),
    ...(typeof (params.turn?.durationMs ?? params.knownTurn?.durationMs) === "number"
      ? { durationMs: params.turn?.durationMs ?? params.knownTurn?.durationMs }
      : {}),
  };
}

const MAX_TRACKED_TURN_ROOT_IDS = 64;
export const MAX_OBSERVED_SLEEP_ITEMS = 256;

/**
 * Records a Codex sleep item by thread, turn, and item, and reports whether
 * the renderer had already shown it. One set lookup, whatever the transcript
 * length; the oldest keys are dropped past MAX_OBSERVED_SLEEP_ITEMS.
 */
function observeCodexSleepItem(
  observed: Set<string>,
  threadKey: string,
  turnId: string | undefined,
  itemId: string,
): boolean {
  staleSleepStartWork.lookups += 1;
  if (!turnId) {
    return false;
  }
  const key = `${threadKey}\u0000${turnId}\u0000${itemId}`;
  if (observed.has(key)) {
    return true;
  }
  observed.add(key);
  if (observed.size > MAX_OBSERVED_SLEEP_ITEMS) {
    const oldest = observed.values().next().value;
    if (oldest !== undefined) observed.delete(oldest);
  }
  return false;
}

function rememberTurnRootId(
  current: ReadonlyMap<string, string> | undefined,
  turnId: string | undefined,
  rootTurnId: string | undefined,
): ReadonlyMap<string, string> | undefined {
  if (!turnId || !rootTurnId || current?.get(turnId) === rootTurnId) {
    return current;
  }
  const next = new Map(current);
  next.delete(turnId);
  next.set(turnId, rootTurnId);
  while (next.size > MAX_TRACKED_TURN_ROOT_IDS) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return next;
}

function backfillEntriesTurnRootId(
  entries: AppServerThreadEntry[],
  turnId: string,
  rootTurnId: string,
): AppServerThreadEntry[] {
  let changed = false;
  const next = entries.map((entry) => {
    if (entry.turn?.id !== turnId || typeof entry.turn.rootTurnId === "string") {
      return entry;
    }
    changed = true;
    return {
      ...entry,
      turn: {
        ...entry.turn,
        rootTurnId,
      },
    };
  });
  return changed ? next : entries;
}

function recordSessionTurnRootId(
  session: ThreadSessionEntry,
  turnId: string | undefined,
  rootTurnId: string | undefined,
): ThreadSessionEntry {
  if (!turnId || !rootTurnId) {
    return session;
  }
  const nextTurnRootIds = rememberTurnRootId(session.turnRootIds, turnId, rootTurnId);
  const nextOptimistic = backfillEntriesTurnRootId(session.optimisticEntries, turnId, rootTurnId);
  const existingReplayEntries = session.response?.replay.entries;
  const nextReplayEntries = existingReplayEntries
    ? backfillEntriesTurnRootId(existingReplayEntries, turnId, rootTurnId)
    : undefined;
  if (
    nextTurnRootIds === session.turnRootIds
    && nextOptimistic === session.optimisticEntries
    && nextReplayEntries === existingReplayEntries
  ) {
    return session;
  }
  return {
    ...session,
    ...(nextTurnRootIds ? { turnRootIds: nextTurnRootIds } : {}),
    optimisticEntries: nextOptimistic,
    ...(session.response && nextReplayEntries && nextReplayEntries !== existingReplayEntries
      ? {
          response: {
            ...session.response,
            replay: {
              ...session.response.replay,
              entries: nextReplayEntries,
            },
          },
        }
      : {}),
  };
}

function findKnownTurnUsageMetadata(
  session: ThreadSessionEntry,
  turnId: string | undefined,
): {
  createdAt?: number;
  isTurnUsage?: boolean;
  pricingAt?: number;
  turn?: AppServerThreadTurnMetadata;
} {
  if (!turnId) {
    return {};
  }
  const entries = [
    ...(session.response?.replay.entries ?? []),
    ...session.optimisticEntries,
  ];
  const recentUsageEntry = session.recentlyCompletedTurnUsage?.entry;
  const turnUsageEntry = entries.find(
    (candidate) =>
      candidate.turn?.id === turnId &&
      candidate.type === "activity" &&
      isTokenUsageActivityEntry(candidate) &&
      tokenUsageActivityScope(candidate) === "turn"
  ) ?? (recentUsageEntry?.turn?.id === turnId ? recentUsageEntry : undefined);
  const entry = turnUsageEntry ?? entries.find((candidate) => candidate.turn?.id === turnId);
  const entryIsTurnUsage =
    entry?.type === "activity" &&
    isTokenUsageActivityEntry(entry) &&
    tokenUsageActivityScope(entry) === "turn";
  const startedAt = entry?.turn?.startedAt ?? readUuidV7Timestamp(turnId);
  const turn = entry?.turn
    ? {
        ...entry.turn,
        ...(typeof startedAt === "number" ? { startedAt } : {}),
      }
    : typeof startedAt === "number"
      ? { id: turnId, startedAt }
      : undefined;
  const createdAt = entry?.turn?.completedAt ?? entry?.createdAt;
  return {
    ...(typeof createdAt === "number" ? { createdAt } : {}),
    ...(entryIsTurnUsage ? { isTurnUsage: true, pricingAt: createdAt } : {}),
    ...(turn ? { turn } : {}),
  };
}

function terminalTurnMatchesActiveTurn(
  session: ThreadSessionEntry,
  terminalTurnId: string | undefined,
  relatedReviewTurnId: string | undefined,
): boolean {
  return Boolean(
    !session.activeTurnId ||
      !terminalTurnId ||
      terminalTurnId === session.activeTurnId ||
      relatedReviewTurnId === session.activeTurnId
  );
}

function shouldAdoptStartedTurn(
  session: ThreadSessionEntry,
  startedTurnId: string | undefined,
): boolean {
  if (!startedTurnId) {
    return false;
  }

  if (!session.activeTurnId) {
    return true;
  }

  if (startedTurnId === session.activeTurnId) {
    return true;
  }

  // Review turns are claimed from review/start and review-mode items before
  // Codex may emit a lone, mismatched turn/started. Do not let that stray
  // lifecycle notification replace the review turn; it has no matching items
  // or terminal event, so adopting it leaves the thread stuck as thinking.
  return session.activeTurnId.startsWith("pending:");
}

function withTurnMetadata<T extends AppServerThreadMessageEntry>(
  entry: T,
  turn: AppServerThreadTurnMetadata | undefined
): T {
  if (!turn) {
    return entry;
  }

  const nextTurn =
    typeof turn.rootTurnId !== "string" && typeof entry.turn?.rootTurnId === "string"
      ? { ...turn, rootTurnId: entry.turn.rootTurnId }
      : turn;
  return {
    ...entry,
    turn: nextTurn,
  };
}

function withTurnMetadataAndPhase(
  entry: AppServerThreadMessageEntry,
  turn: AppServerThreadTurnMetadata | undefined,
  phase: AppServerThreadMessageEntry["phase"] | undefined
): AppServerThreadMessageEntry {
  const nextEntry = withTurnMetadata(entry, turn);
  if (!phase || nextEntry.phase || nextEntry.role !== "assistant") {
    return nextEntry;
  }

  return {
    ...nextEntry,
    phase,
  };
}

function withCompletedAssistantTimestamp(
  entry: AppServerThreadMessageEntry,
  params: {
    completedAt: number;
    phase: AppServerThreadMessageEntry["phase"] | undefined;
  }
): AppServerThreadMessageEntry {
  if (
    entry.role !== "assistant" ||
    (params.phase && params.phase !== "final")
  ) {
    return entry;
  }

  return {
    ...entry,
    createdAt: params.completedAt,
  };
}

function settleTurnActivity(
  entry: AppServerThreadEntry,
  turn: AppServerThreadTurnMetadata,
  liveToolItemIds?: ReadonlySet<string>,
  terminalLiveDetailsById?: ReadonlyMap<string, AppServerThreadActivityDetail>,
): AppServerThreadEntry {
  const nextTurn =
    typeof turn.rootTurnId !== "string" && typeof entry.turn?.rootTurnId === "string"
      ? { ...turn, rootTurnId: entry.turn.rootTurnId }
      : turn;
  if (entry.type === "reasoning") {
    return {
      ...entry,
      turn: nextTurn,
      ...(entry.status === "in_progress"
        ? { status: nextTurn.status === "completed" ? ("completed" as const) : ("cancelled" as const) }
        : {}),
    };
  }
  if (entry.type !== "activity") return { ...entry, turn: nextTurn };
  // A completed Codex turn can leave a command session running. Keep
  // only items with a live start notification pending their completion; other
  // unfinished items have no evidence of work after the turn boundary.
  // First apply any live terminal detail already recorded in optimisticEntries
  // (e.g. a mid-turn read saw the item in_progress before live item/completed
  // arrived) so turn completion never overwrites a completed tool as cancelled.
  let matchedLiveUpdates: AppServerThreadActivityDetail[] | undefined;
  if (terminalLiveDetailsById?.size) {
    for (const detail of entry.details) {
      if (readActivityDetailStatus(entry, detail) !== "in_progress") {
        continue;
      }
      const parentId = commandActionParentId(detail);
      const settled =
        terminalLiveDetailsById.get(detail.id)
        ?? (parentId !== detail.id ? terminalLiveDetailsById.get(parentId) : undefined);
      if (settled) {
        matchedLiveUpdates ??= [];
        matchedLiveUpdates.push(settled);
      }
    }
  }
  const baseDetails = matchedLiveUpdates
    ? mergeCoalescedActivityDetails(entry.details, matchedLiveUpdates)
    : entry.details;
  let needsLifecycle = entry.status === "in_progress" || Boolean(matchedLiveUpdates);
  let summary = entry.summary;
  const details = baseDetails.map((detail) => {
    if (detail.status !== "in_progress") {
      return detail;
    }
    const parentId = commandActionParentId(detail);
    const stillRunningLive =
      nextTurn.status === "completed"
      && Boolean(
        liveToolItemIds?.has(detail.id)
        || (parentId !== detail.id && liveToolItemIds?.has(parentId)),
      );
    if (stillRunningLive) return detail;
    needsLifecycle = true;
    const cancelled = cancelUnfinishedActivityDetail(detail);
    // A summary that only repeats the detail label follows its relabel.
    if (summary === detail.label) summary = cancelled.label;
    return cancelled;
  });
  const lifecycle = needsLifecycle && details.length ? summarizeActivityLifecycle(details) : undefined;
  return {
    ...entry,
    summary,
    turn: nextTurn,
    details,
    ...lifecycle,
    status: lifecycle?.status ?? (entry.status === "in_progress" ? "cancelled" : entry.status),
  };
}

function collectTerminalLiveActivityDetails(
  optimisticEntries: readonly AppServerThreadEntry[] | undefined,
  turnId: string,
): Map<string, AppServerThreadActivityDetail> | undefined {
  if (!optimisticEntries?.length) {
    return undefined;
  }
  let byId: Map<string, AppServerThreadActivityDetail> | undefined;
  for (const entry of optimisticEntries) {
    if (entry.type !== "activity" || entry.turn?.id !== turnId) {
      continue;
    }
    for (const detail of entry.details) {
      if (!isTerminalActivityStatus(detail.status)) {
        continue;
      }
      byId ??= new Map();
      byId.set(detail.id, detail);
    }
  }
  return byId;
}

function withCompletedResponseTurnMetadata(
  response: AppServerReadThreadResponse | undefined,
  turn: AppServerThreadTurnMetadata | undefined,
  unphasedAssistantPhase?: AppServerThreadMessageEntry["phase"],
  liveToolItemIds?: ReadonlySet<string>,
  promotedFinalMessageId?: string,
  optimisticEntries?: readonly AppServerThreadEntry[],
): AppServerReadThreadResponse | undefined {
  if (!response || !turn) {
    return response;
  }
  const terminalLiveDetailsById = collectTerminalLiveActivityDetails(
    optimisticEntries,
    turn.id,
  );

  return {
    ...response,
    replay: {
      ...response.replay,
      entries: response.replay.entries.map((entry) =>
        entry.turn?.id === turn.id
          ? entry.type === "message"
            ? promotedFinalMessageId && entry.id === promotedFinalMessageId
              ? { ...withTurnMetadata(entry, turn), phase: "final" as const }
              : withTurnMetadataAndPhase(entry, turn, unphasedAssistantPhase)
            : settleTurnActivity(entry, turn, liveToolItemIds, terminalLiveDetailsById)
          : entry
      ),
    },
  };
}

/**
 * When a live ACP turn finishes without a post-tool final reply, its sole
 * pre-tool bubble arrived as `phase: "partial"` (to keep messaging quiet mid-turn)
 * even though replay records it as `phase: "final"`. Promote that trailing
 * partial reply back to `"final"` on turn completion so desktop grouping matches
 * replay (e.g., staying visible when followed only by failed tools).
 */
function findPromotableAcpPartialReplyId(params: {
  backend: AppServerBackendKind;
  completedTurn: AppServerThreadTurnMetadata | undefined;
  entries: readonly AppServerThreadEntry[];
  shouldAppendFinalMessage: boolean;
}): string | undefined {
  if (
    !params.backend.startsWith("acp:")
    || params.completedTurn?.status !== "completed"
    || params.shouldAppendFinalMessage
  ) {
    return undefined;
  }
  const turnId = params.completedTurn.id;
  let lastPartialId: string | undefined;
  let sawFinal = false;
  for (const entry of params.entries) {
    if (entry.turn?.id !== turnId || entry.type !== "message") {
      continue;
    }
    if (entry.role === "user") {
      lastPartialId = undefined;
      sawFinal = false;
      continue;
    }
    if (entry.role === "assistant") {
      if (entry.phase === "final") {
        sawFinal = true;
        lastPartialId = undefined;
      } else if (entry.phase === "partial") {
        lastPartialId = entry.id;
      }
    }
  }
  return sawFinal ? undefined : lastPartialId;
}

function normalizeLiveAssistantMessagePhase(
  value: unknown
): AppServerThreadMessageEntry["phase"] | undefined {
  if (value === "commentary") {
    return "commentary";
  }
  if (value === "partial" || value === "partial_answer") {
    return "partial";
  }
  if (value === "final" || value === "final_answer") {
    return "final";
  }
  return undefined;
}

function flushPendingAssistantToOptimistic(
  current: ThreadSessionEntry
): ThreadSessionEntry {
  if (!current.pendingAssistantMessage) {
    return current;
  }

  return {
    ...current,
    optimisticEntries: mergeItems(current.optimisticEntries, [
      current.pendingAssistantMessage,
    ]),
    pendingAssistantMessage: undefined,
  };
}

function discardBrowserCompletionDrafts(
  drafts: ThreadSessionEntry["browserCompletionDrafts"],
  discard: (entry: AppServerThreadMessageEntry) => boolean,
): ThreadSessionEntry["browserCompletionDrafts"] {
  let remaining: Map<string, AppServerThreadMessageEntry> | undefined;
  for (const [id, entry] of drafts ?? []) {
    if (discard(entry)) {
      remaining ??= new Map(drafts);
      remaining.delete(id);
    }
  }
  return remaining ? (remaining.size > 0 ? remaining : undefined) : drafts;
}

function updateActivityEntry(
  entry: AppServerThreadActivityEntry,
  details: AppServerThreadActivityDetail[],
  turn: AppServerThreadTurnMetadata | undefined
): AppServerThreadActivityEntry {
  const mergedDetails = entry.id.startsWith("live-tools-")
    ? mergeActivityDetails(entry.details, details)
    : mergeCoalescedActivityDetails(entry.details, details);
  const lifecycle = summarizeActivityLifecycle(mergedDetails);
  return {
    ...entry,
    ...lifecycle,
    createdAt: mergedDetails[0]?.startedAtMs ?? entry.createdAt,
    summary: summarizeLiveActivity(mergedDetails),
    details: mergedDetails,
    ...(entry.turn ?? turn ? { turn: entry.turn ?? turn } : {}),
  };
}

function isThreadLocalTranscriptNotification(
  notification: AppServerNotification
): boolean {
  return (
    notification.method === "item/started" ||
    notification.method === "item/completed" ||
    notification.method === "item/agentMessage/delta" ||
    notification.method === "item/reasoning/summaryPartAdded" ||
    notification.method === "item/reasoning/summaryTextDelta" ||
    notification.method === "item/reasoning/textDelta" ||
    notification.method === "item/transientMessage/updated" ||
    notification.method === "item/mcpToolCall/progress" ||
    notification.method === "item/commandExecution/outputDelta" ||
    notification.method === "item/fileChange/outputDelta" ||
    notification.method === "item/fileChange/patchUpdated" ||
    notification.method === "thread/tokenUsage/updated" ||
    notification.method === "thread/contextWindow/updated"
  );
}

const NO_RESPONSE_ENTRIES: AppServerThreadEntry[] = [];

// Live entry lists whose last row upsertLiveActivityEntry has shown to be the
// transcript's last row, keyed to the response entries it checked against.
// The merge is a pure function of those two arrays, so while both are the
// same objects the answer holds without merging the whole tail again for
// every streamed tool item.
const lastLiveActivityVerifiedAgainst = new WeakMap<
  AppServerThreadEntry[],
  AppServerThreadEntry[]
>();

/** True when the merge would place both entries identically. */
function sameMergePlacement(
  left: AppServerThreadEntry,
  right: AppServerThreadEntry,
): boolean {
  return (
    left.id === right.id
    && left.type === right.type
    && left.createdAt === right.createdAt
    && left.turn?.id === right.turn?.id
    && readRendererSequence(left) === readRendererSequence(right)
    && isTokenUsageActivityEntry(left) === isTokenUsageActivityEntry(right)
    && isMonitorUsageActivityEntry(left) === isMonitorUsageActivityEntry(right)
  );
}

/**
 * True when a new tool can join this live row: the row renders last, and no
 * assistant message or thought of its turn has a later renderer sequence. A
 * tool that starts after commentary belongs below that commentary, even when
 * the merge has placed the older row underneath it.
 */
function isOpenLiveToolRow(
  merged: AppServerThreadEntry[],
  row: AppServerThreadActivityEntry,
): boolean {
  if (merged.at(-1)?.id !== row.id) {
    return false;
  }
  const rowSequence = readRendererSequence(row);
  if (typeof rowSequence !== "number") {
    return true;
  }
  const followsRow = (entry: AppServerThreadEntry) =>
    (entry.type === "reasoning" || (entry.type === "message" && entry.role === "assistant"))
    && entry.turn?.id === row.turn?.id
    && (readRendererSequence(entry) ?? -Infinity) > rowSequence;
  return !merged.some(followsRow);
}

function insertReplayActivityOverride(
  entries: AppServerThreadEntry[],
  updated: AppServerThreadActivityEntry,
): AppServerThreadEntry[] {
  // Place replay-ID overrides before any trailing `live-tools-*` tail so
  // updating an earlier replayed command never displaces the active tail row
  // and splits subsequent live tools into adjacent groups.
  let insertIndex = entries.length;
  while (
    insertIndex > 0
    && entries[insertIndex - 1]?.type === "activity"
    && entries[insertIndex - 1]!.id.startsWith("live-tools-")
  ) {
    insertIndex -= 1;
  }
  return [
    ...entries.slice(0, insertIndex),
    updated,
    ...entries.slice(insertIndex),
  ];
}

function findInProgressReplayActivityForCommand(
  responseEntries: AppServerThreadEntry[],
  itemId: string,
): AppServerThreadActivityEntry | undefined {
  if (responseEntries.length === 0) {
    return undefined;
  }
  const replayIndex = getReplayActivityIndex(responseEntries);
  const expandedId = `${itemId}-1`;
  const checkBucket = (
    bucket: AppServerThreadActivityEntry[] | undefined,
    requireCommand: boolean,
  ): AppServerThreadActivityEntry | undefined => {
    if (!bucket) {
      return undefined;
    }
    for (let index = bucket.length - 1; index >= 0; index -= 1) {
      const candidate = bucket[index]!;
      const detail = getActivityDetailIndex(candidate).detailById.get(
        requireCommand ? expandedId : itemId,
      );
      if (
        detail
        && detail.status === "in_progress"
        && (!requireCommand || (detail.command !== undefined && canHaveCommandActions(detail)))
      ) {
        return candidate;
      }
    }
    return undefined;
  };
  return (
    checkBucket(replayIndex.byDetailId.get(itemId), false)
    ?? checkBucket(replayIndex.byDetailId.get(expandedId), true)
  );
}

function upsertLiveActivityEntry(
  current: ThreadSessionEntry,
  params: {
    details: AppServerThreadActivityDetail[];
    now: number;
    codexItemId?: string;
    threadId: string;
    turn?: AppServerThreadTurnMetadata;
  }
): ThreadSessionEntry {
  if (params.details.length === 0) {
    return current;
  }

  const flushed = flushPendingAssistantToOptimistic(current);
  let matchingIndex = -1;
  for (let index = flushed.optimisticEntries.length - 1; index >= 0; index -= 1) {
    const entry = flushed.optimisticEntries[index];
    if (entry?.type !== "activity") {
      continue;
    }
    const { detailById } = getActivityDetailIndex(entry);
    const isLiveTools = entry.id.startsWith("live-tools-");
    if (
      params.details.some((detail) =>
        detailById.has(detail.id)
        || (params.codexItemId !== undefined && !isLiveTools && detailById.has(firstReplayDetailId(detail))),
      )
    ) {
      matchingIndex = index;
      break;
    }
  }

  if (matchingIndex !== -1) {
    const optimisticEntries = [...flushed.optimisticEntries];
    const existing = optimisticEntries[matchingIndex] as AppServerThreadActivityEntry;
    const updated = updateActivityEntry(existing, params.details, params.turn);
    optimisticEntries[matchingIndex] = updated;
    // A tool that finishes moves no row, so a last row shown open before the
    // update stays open; the next tool joins it without merging again.
    const verifiedAgainst = lastLiveActivityVerifiedAgainst.get(flushed.optimisticEntries);
    if (verifiedAgainst && sameMergePlacement(existing, updated)) {
      lastLiveActivityVerifiedAgainst.set(optimisticEntries, verifiedAgainst);
    }
    return {
      ...flushed,
      expectOwnUpdate: true,
      interacted: true,
      lastTouchedAt: params.now,
      optimisticEntries,
    };
  }

  // An identified item keeps its replay position even when the read omitted
  // its status or the provider repeats a completion after a revision hook.
  const responseEntries = flushed.response?.replay.entries ?? NO_RESPONSE_ENTRIES;
  if (responseEntries.length > 0) {
    const isGuardianUpdate = params.details.some((detail) => detail.guardianReview !== undefined);
    const replayIndex = getReplayActivityIndex(responseEntries);
    let replayedMatch: AppServerThreadActivityEntry | undefined;
    const matchCandidateBucket = (
      candidates: AppServerThreadActivityEntry[] | undefined,
      detailId: string,
    ): AppServerThreadActivityEntry | undefined => {
      if (!candidates) {
        return undefined;
      }
      for (let index = candidates.length - 1; index >= 0; index -= 1) {
        const candidate = candidates[index]!;
        if (isGuardianUpdate) {
          return candidate;
        }
        if (
          params.turn?.id
          && candidate.turn?.id === params.turn.id
          && (detailId === params.codexItemId
            || getActivityDetailIndex(candidate).inProgressIds.has(detailId))
        ) {
          return candidate;
        }
      }
      return undefined;
    };
    for (const incomingDetail of params.details) {
      replayedMatch =
        matchCandidateBucket(replayIndex.byDetailId.get(incomingDetail.id), incomingDetail.id);
      if (!replayedMatch && params.codexItemId !== undefined) {
        const expandedId = firstReplayDetailId(incomingDetail);
        if (expandedId !== incomingDetail.id) {
          replayedMatch = matchCandidateBucket(replayIndex.byDetailId.get(expandedId), expandedId);
        }
      }
      if (replayedMatch) {
        break;
      }
    }
    if (replayedMatch) {
      const updated = updateActivityEntry(replayedMatch, params.details, params.turn);
      const optimisticEntries = insertReplayActivityOverride(
        flushed.optimisticEntries,
        updated,
      );
      return {
        ...flushed,
        expectOwnUpdate: true,
        interacted: true,
        lastTouchedAt: params.now,
        optimisticEntries,
      };
    }
  }

  const lastOptimisticEntry = flushed.optimisticEntries[flushed.optimisticEntries.length - 1];
  // New detail joins the last live tool row only while nothing renders below
  // it and no commentary or thought of its turn was observed after it. Other
  // live activity rows, such as a compaction notice, never take tools. The
  // cheap checks run first; the merge answers the rest, once per change to
  // the response or to the other live rows.
  const canMergeWithLastActivity =
    lastOptimisticEntry?.type === "activity" &&
    lastOptimisticEntry.id.startsWith("live-tools-") &&
    lastOptimisticEntry.turn?.id === params.turn?.id &&
    (
      lastLiveActivityVerifiedAgainst.get(flushed.optimisticEntries) === responseEntries
      || isOpenLiveToolRow(
        mergeTranscriptEntries(responseEntries, flushed.optimisticEntries),
        lastOptimisticEntry,
      )
    );

  if (canMergeWithLastActivity) {
    const updated = updateActivityEntry(
      lastOptimisticEntry as AppServerThreadActivityEntry,
      params.details,
      params.turn
    );

    const optimisticEntries = [
      ...flushed.optimisticEntries.slice(0, -1),
      updated,
    ];
    // New details change no field the merge places a row by, so the updated
    // row is still last against the same response.
    if (sameMergePlacement(lastOptimisticEntry, updated)) {
      lastLiveActivityVerifiedAgainst.set(optimisticEntries, responseEntries);
    }
    return {
      ...flushed,
      expectOwnUpdate: true,
      interacted: true,
      lastTouchedAt: params.now,
      optimisticEntries,
    };
  }

  const id = `live-tools-${params.turn?.id ?? params.threadId}-${flushed.nextLiveEntrySequence}`;
  return {
    ...flushed,
    expectOwnUpdate: true,
    interacted: true,
    lastTouchedAt: params.now,
    nextLiveEntrySequence: flushed.nextLiveEntrySequence + 1,
    optimisticEntries: [
      ...flushed.optimisticEntries,
      buildLiveActivityEntry({
        id,
        createdAt: params.details[0]?.startedAtMs ?? params.details[0]?.completedAtMs ?? params.now,
        details: params.details,
        rendererSequence: flushed.nextLiveEntrySequence,
        turn: params.turn,
      }),
    ],
  };
}

function upsertLiveFileChangeEntry(
  current: ThreadSessionEntry,
  params: {
    delta: string;
    entryId: string;
    now: number;
    turn?: AppServerThreadTurnMetadata;
  }
): ThreadSessionEntry {
  const incomingDetails = parseFileChangeOutput(params.delta, params.entryId);
  if (incomingDetails.length === 0) {
    return current;
  }

  const flushed = flushPendingAssistantToOptimistic(current);
  const matchingIndex = flushed.optimisticEntries.findIndex(
    (entry): entry is AppServerThreadActivityEntry =>
      entry.type === "activity" && entry.id === params.entryId
  );

  if (matchingIndex !== -1) {
    const existing = flushed.optimisticEntries[matchingIndex] as AppServerThreadActivityEntry;
    // Structured `item/fileChange/patchUpdated` snapshots supersede text-parsed
    // `outputDelta` rows on the same entry; keep structured diffs and +/- counts intact.
    if (existing.details.some((detail) => detail.fileDiff !== undefined)) {
      return current;
    }
    const optimisticEntries = [...flushed.optimisticEntries];
    const mergedDetails = mergeActivityDetails(existing.details, incomingDetails);
    optimisticEntries[matchingIndex] = {
      ...existing,
      summary: formatChangedFileSummary({
        count: mergedDetails.length,
        prefix: "Changed",
        additions: 0,
        removals: 0,
      }),
      details: mergedDetails,
      ...(existing.turn ?? params.turn ? { turn: existing.turn ?? params.turn } : {}),
    };
    return {
      ...flushed,
      expectOwnUpdate: true,
      interacted: true,
      lastTouchedAt: params.now,
      optimisticEntries,
    };
  }

  const entry = buildFileChangeOutputEntry({
    delta: params.delta,
    id: params.entryId,
    createdAt: params.now,
    rendererSequence: flushed.nextLiveEntrySequence,
    turn: params.turn,
  });
  if (!entry) {
    return current;
  }

  return {
    ...flushed,
    expectOwnUpdate: true,
    interacted: true,
    lastTouchedAt: params.now,
    nextLiveEntrySequence: flushed.nextLiveEntrySequence + 1,
    optimisticEntries: [...flushed.optimisticEntries, entry],
  };
}

function upsertLiveFileChangePatchEntry(
  current: ThreadSessionEntry,
  params: {
    changes: Array<{ path?: string; kind?: unknown; diff?: string }>;
    entryId: string;
    now: number;
    turn?: AppServerThreadTurnMetadata;
  }
): ThreadSessionEntry {
  const incomingDetails = buildFileChangePatchDetails(params.changes, params.entryId);
  if (incomingDetails.length === 0) {
    return current;
  }

  const flushed = flushPendingAssistantToOptimistic(current);
  let matchingIndex = -1;
  for (let index = flushed.optimisticEntries.length - 1; index >= 0; index -= 1) {
    const entry = flushed.optimisticEntries[index];
    if (entry?.type === "activity" && entry.id === params.entryId) {
      matchingIndex = index;
      break;
    }
  }

  if (matchingIndex !== -1) {
    const optimisticEntries = [...flushed.optimisticEntries];
    const existing = optimisticEntries[matchingIndex] as AppServerThreadActivityEntry;
    // `item/fileChange/patchUpdated` carries the authoritative change snapshot
    // for this item, replacing any prior text-parsed `outputDelta` rows or
    // removed/reordered files rather than appending duplicates.
    let additions = 0;
    let removals = 0;
    for (const detail of incomingDetails) {
      additions += detail.fileDiff?.additions ?? 0;
      removals += detail.fileDiff?.removals ?? 0;
    }
    optimisticEntries[matchingIndex] = {
      ...existing,
      summary: formatChangedFileSummary({
        count: incomingDetails.length,
        prefix: "Changed",
        additions,
        removals,
      }),
      details: incomingDetails,
      ...(existing.turn ?? params.turn ? { turn: existing.turn ?? params.turn } : {}),
    };
    return {
      ...flushed,
      expectOwnUpdate: true,
      interacted: true,
      lastTouchedAt: params.now,
      optimisticEntries,
    };
  }

  const entry = buildFileChangePatchEntry({
    changes: params.changes,
    details: incomingDetails,
    id: params.entryId,
    createdAt: params.now,
    rendererSequence: flushed.nextLiveEntrySequence,
    turn: params.turn,
  });
  if (!entry) {
    return current;
  }

  return {
    ...flushed,
    expectOwnUpdate: true,
    interacted: true,
    lastTouchedAt: params.now,
    nextLiveEntrySequence: flushed.nextLiveEntrySequence + 1,
    optimisticEntries: [...flushed.optimisticEntries, entry],
  };
}

function upsertLiveReasoningEntry(
  current: ThreadSessionEntry,
  params: {
    itemId: string;
    now: number;
    turn?: AppServerThreadTurnMetadata;
    item?: Record<string, unknown>;
    status?: AppServerThreadReasoningEntry["status"];
    completed?: boolean;
    delta?: CodexReasoningDeltaNotification;
  },
): ThreadSessionEntry {
  let preFlushMatchIndex = -1;
  for (let index = current.optimisticEntries.length - 1; index >= 0; index -= 1) {
    const entry = current.optimisticEntries[index];
    if (entry?.type === "reasoning" && entry.id === params.itemId) {
      preFlushMatchIndex = index;
      break;
    }
  }
  // Keep an open final assistant bubble pending when a mid-response reasoning
  // block arrives or updates, so subsequent text deltas continue appending to
  // the same bubble and the reasoning block orders directly ahead of it (matching
  // replay). Commentary bubbles still flush before subsequent reasoning items.
  const keepPendingFinalAssistant =
    preFlushMatchIndex !== -1 || current.pendingAssistantMessage?.phase === "final";
  const flushed = keepPendingFinalAssistant
    ? current
    : flushPendingAssistantToOptimistic(current);
  let matchingIndex = preFlushMatchIndex;
  if (matchingIndex === -1) {
    for (let index = flushed.optimisticEntries.length - 1; index >= 0; index -= 1) {
      const entry = flushed.optimisticEntries[index];
      if (entry?.type === "reasoning" && entry.id === params.itemId) {
        matchingIndex = index;
        break;
      }
    }
  }
  let existing: AppServerThreadReasoningEntry | undefined =
    matchingIndex !== -1
      ? (flushed.optimisticEntries[matchingIndex] as AppServerThreadReasoningEntry)
      : undefined;
  if (
    !existing
    && flushed.response?.replay.entries
    && getReplayActivityIndex(flushed.response.replay.entries).entryIds.has(params.itemId)
  ) {
    const replayEntries = flushed.response.replay.entries;
    for (let index = replayEntries.length - 1; index >= 0; index -= 1) {
      const entry = replayEntries[index];
      if (entry?.type === "reasoning" && entry.id === params.itemId) {
        existing = entry;
        break;
      }
    }
  }

  const nextEntry = params.delta
    ? applyCodexReasoningDelta(existing, params.delta, {
        now: params.now,
        turn: params.turn,
      })
    : params.item
      ? buildCodexReasoningEntry(params.item, {
          createdAt: params.now,
          ...(params.completed ? { completedAt: params.now } : {}),
          status: params.status ?? (params.completed ? "completed" : "in_progress"),
          turn: params.turn,
          existing,
        })
      : undefined;

  if (!nextEntry || (nextEntry === existing && !params.completed)) {
    return current;
  }

  // Drop empty encrypted-only reasoning items upon completion so live and replay match.
  if (params.completed && !hasReasoningEntryText(nextEntry)) {
    if (matchingIndex === -1) {
      return current;
    }
    const optimisticEntries = flushed.optimisticEntries.filter((_, index) => index !== matchingIndex);
    return {
      ...flushed,
      expectOwnUpdate: true,
      interacted: true,
      lastTouchedAt: params.now,
      optimisticEntries,
    };
  }

  const sequence = readRendererSequence(existing) ?? flushed.nextLiveEntrySequence;
  const sequencedEntry = withRendererSequence(nextEntry, sequence);
  let nextPendingAssistantMessage = flushed.pendingAssistantMessage;
  let nextLiveEntrySequence = Math.max(flushed.nextLiveEntrySequence, sequence + 1);
  if (
    nextPendingAssistantMessage?.phase === "final"
    && (readRendererSequence(nextPendingAssistantMessage) ?? -1) <= sequence
  ) {
    const bumpedSequence = nextLiveEntrySequence;
    nextPendingAssistantMessage = withRendererSequence(nextPendingAssistantMessage, bumpedSequence);
    nextLiveEntrySequence = bumpedSequence + 1;
  }

  if (matchingIndex !== -1) {
    const optimisticEntries = [...flushed.optimisticEntries];
    optimisticEntries[matchingIndex] = sequencedEntry;
    return {
      ...flushed,
      expectOwnUpdate: true,
      interacted: true,
      lastTouchedAt: params.now,
      nextLiveEntrySequence,
      optimisticEntries,
      pendingAssistantMessage: nextPendingAssistantMessage,
    };
  }

  return {
    ...flushed,
    expectOwnUpdate: true,
    interacted: true,
    lastTouchedAt: params.now,
    nextLiveEntrySequence,
    optimisticEntries: [...flushed.optimisticEntries, sequencedEntry],
    pendingAssistantMessage: nextPendingAssistantMessage,
  };
}

function appendLiveCommandOutputDelta(
  current: ThreadSessionEntry,
  params: {
    delta: string;
    itemId: string;
    now: number;
  }
): ThreadSessionEntry {
  let matchingIndex = -1;
  for (let index = current.optimisticEntries.length - 1; index >= 0; index -= 1) {
    const entry = current.optimisticEntries[index];
    if (entry?.type !== "activity") {
      continue;
    }
    const { detailById } = getActivityDetailIndex(entry);
    const expanded = detailById.get(`${params.itemId}-1`);
    if (
      detailById.has(params.itemId)
      || (expanded?.command !== undefined && canHaveCommandActions(expanded))
    ) {
      matchingIndex = index;
      break;
    }
  }
  if (matchingIndex === -1) {
    const replayedMatch = findInProgressReplayActivityForCommand(
      current.response?.replay.entries ?? NO_RESPONSE_ENTRIES,
      params.itemId,
    );
    if (!replayedMatch) {
      return current;
    }
    const updated = appendCommandOutputDelta(replayedMatch, {
      delta: params.delta,
      itemId: params.itemId,
    });
    return {
      ...current,
      expectOwnUpdate: true,
      interacted: true,
      lastTouchedAt: params.now,
      optimisticEntries: insertReplayActivityOverride(
        current.optimisticEntries,
        updated,
      ),
    };
  }

  const optimisticEntries = [...current.optimisticEntries];
  optimisticEntries[matchingIndex] = appendCommandOutputDelta(
    optimisticEntries[matchingIndex] as AppServerThreadActivityEntry,
    {
      delta: params.delta,
      itemId: params.itemId,
    }
  );

  return {
    ...current,
    expectOwnUpdate: true,
    interacted: true,
    lastTouchedAt: params.now,
    optimisticEntries,
  };
}

type BufferedReasoningDeltaOp =
  | { kind: "summaryPartAdded"; summaryIndex: number }
  | { kind: "summaryTextDelta"; summaryIndex: number; chunks: string[] }
  | { kind: "textDelta"; contentIndex: number; chunks: string[] };

type BufferedFileChangeDelta = {
  deltas: string[];
  now: number;
  turn?: AppServerThreadTurnMetadata;
};

type BufferedReasoningDeltaBatch = {
  now: number;
  ops: BufferedReasoningDeltaOp[];
  turn?: AppServerThreadTurnMetadata;
};

type PendingThreadStreamingDeltas = {
  commandOutputs?: Map<string, string[]>;
  fileChangeOutputs?: Map<string, BufferedFileChangeDelta>;
  lastTouchedAt: number;
  reasoningDeltas?: Map<string, BufferedReasoningDeltaBatch>;
};

function appendBufferedCommandOutput(
  buffer: PendingThreadStreamingDeltas,
  itemId: string,
  delta: string,
  now: number
): void {
  buffer.commandOutputs ??= new Map();
  let chunks = buffer.commandOutputs.get(itemId);
  if (!chunks) {
    chunks = [];
    buffer.commandOutputs.set(itemId, chunks);
  }
  chunks.push(delta);
  buffer.lastTouchedAt = Math.max(buffer.lastTouchedAt, now);
}

function appendBufferedFileChangeDelta(
  buffer: PendingThreadStreamingDeltas,
  entryId: string,
  delta: string,
  turn: AppServerThreadTurnMetadata | undefined,
  now: number
): void {
  buffer.fileChangeOutputs ??= new Map();
  const existing = buffer.fileChangeOutputs.get(entryId);
  if (existing) {
    existing.deltas.push(delta);
    existing.now = Math.max(existing.now, now);
    if (!existing.turn && turn) {
      existing.turn = turn;
    }
  } else {
    buffer.fileChangeOutputs.set(entryId, {
      deltas: [delta],
      now,
      ...(turn ? { turn } : {}),
    });
  }
  buffer.lastTouchedAt = Math.max(buffer.lastTouchedAt, now);
}

function appendBufferedReasoningDelta(
  buffer: PendingThreadStreamingDeltas,
  itemId: string,
  notification: CodexReasoningDeltaNotification,
  turn: AppServerThreadTurnMetadata | undefined,
  now: number
): void {
  buffer.reasoningDeltas ??= new Map();
  let batch = buffer.reasoningDeltas.get(itemId);
  if (!batch) {
    batch = {
      now,
      ops: [],
      ...(turn ? { turn } : {}),
    };
    buffer.reasoningDeltas.set(itemId, batch);
  } else {
    batch.now = Math.max(batch.now, now);
    if (!batch.turn && turn) {
      batch.turn = turn;
    }
  }

  const lastOp = batch.ops[batch.ops.length - 1];
  if (notification.method === "item/reasoning/summaryPartAdded") {
    batch.ops.push({
      kind: "summaryPartAdded",
      summaryIndex: notification.params.summaryIndex,
    });
  } else if (notification.method === "item/reasoning/summaryTextDelta") {
    if (
      lastOp?.kind === "summaryTextDelta"
      && lastOp.summaryIndex === notification.params.summaryIndex
    ) {
      lastOp.chunks.push(notification.params.delta);
    } else {
      batch.ops.push({
        kind: "summaryTextDelta",
        summaryIndex: notification.params.summaryIndex,
        chunks: [notification.params.delta],
      });
    }
  } else if (
    lastOp?.kind === "textDelta"
    && lastOp.contentIndex === notification.params.contentIndex
  ) {
    lastOp.chunks.push(notification.params.delta);
  } else {
    batch.ops.push({
      kind: "textDelta",
      contentIndex: notification.params.contentIndex,
      chunks: [notification.params.delta],
    });
  }
  buffer.lastTouchedAt = Math.max(buffer.lastTouchedAt, now);
}

function hasPendingStreamingOverlays(session: ThreadSessionEntry): boolean {
  return Boolean(
    session.pendingCommandOutputs?.size
    || session.pendingFileChangeEntries?.size
    || session.pendingReasoningEntries?.size
  );
}

function foldPendingStreamingToOptimistic(
  current: ThreadSessionEntry
): ThreadSessionEntry {
  if (!hasPendingStreamingOverlays(current)) {
    return current;
  }

  let optimisticEntries: AppServerThreadEntry[] | undefined;
  const ensureOptimisticEntries = () => {
    if (!optimisticEntries) {
      optimisticEntries = [...current.optimisticEntries];
    }
    return optimisticEntries;
  };

  if (current.pendingCommandOutputs && current.pendingCommandOutputs.size > 0) {
    const remainingOutputs = new Map(current.pendingCommandOutputs);
    for (
      let index = current.optimisticEntries.length - 1;
      index >= 0 && remainingOutputs.size > 0;
      index -= 1
    ) {
      const entry = (optimisticEntries ?? current.optimisticEntries)[index];
      if (entry?.type !== "activity") {
        continue;
      }
      let matchedDeltas: Map<string, string> | undefined;
      for (const detail of entry.details) {
        const directDelta = remainingOutputs.get(detail.id);
        if (directDelta !== undefined) {
          matchedDeltas ??= new Map();
          matchedDeltas.set(detail.id, directDelta);
          remainingOutputs.delete(detail.id);
          continue;
        }
        if (detail.command !== undefined) {
          const parentId = commandActionParentId(detail);
          if (parentId !== detail.id) {
            const parentDelta = remainingOutputs.get(parentId);
            if (parentDelta !== undefined) {
              matchedDeltas ??= new Map();
              matchedDeltas.set(parentId, parentDelta);
              remainingOutputs.delete(parentId);
            }
          }
        }
      }
      if (matchedDeltas) {
        ensureOptimisticEntries()[index] = appendCommandOutputDeltas(
          entry,
          matchedDeltas
        );
      }
    }
    if (remainingOutputs.size > 0 && current.response?.replay.entries.length) {
      const deltasByReplayId = new Map<
        string,
        { entry: AppServerThreadActivityEntry; deltas: Map<string, string> }
      >();
      for (const [itemId, delta] of remainingOutputs) {
        const match = findInProgressReplayActivityForCommand(
          current.response.replay.entries,
          itemId,
        );
        if (!match) {
          continue;
        }
        const bucket = deltasByReplayId.get(match.id) ?? {
          entry: match,
          deltas: new Map<string, string>(),
        };
        bucket.deltas.set(itemId, delta);
        deltasByReplayId.set(match.id, bucket);
      }
      for (const { entry, deltas } of deltasByReplayId.values()) {
        const updated = appendCommandOutputDeltas(entry, deltas);
        if (updated !== entry) {
          optimisticEntries = insertReplayActivityOverride(
            optimisticEntries ?? current.optimisticEntries,
            updated,
          );
        }
      }
    }
  }

  if (current.pendingFileChangeEntries && current.pendingFileChangeEntries.size > 0) {
    const remainingFileChanges = new Map(current.pendingFileChangeEntries);
    for (
      let index = current.optimisticEntries.length - 1;
      index >= 0 && remainingFileChanges.size > 0;
      index -= 1
    ) {
      const entry = (optimisticEntries ?? current.optimisticEntries)[index];
      if (entry?.type !== "activity") {
        continue;
      }
      const pendingEntry = remainingFileChanges.get(entry.id);
      if (pendingEntry) {
        ensureOptimisticEntries()[index] = pendingEntry;
        remainingFileChanges.delete(entry.id);
      }
    }
  }

  if (current.pendingReasoningEntries && current.pendingReasoningEntries.size > 0) {
    const remainingReasoning = new Map(current.pendingReasoningEntries);
    for (
      let index = current.optimisticEntries.length - 1;
      index >= 0 && remainingReasoning.size > 0;
      index -= 1
    ) {
      const entry = (optimisticEntries ?? current.optimisticEntries)[index];
      if (entry?.type !== "reasoning") {
        continue;
      }
      const pendingEntry = remainingReasoning.get(entry.id);
      if (pendingEntry) {
        ensureOptimisticEntries()[index] = pendingEntry;
        remainingReasoning.delete(entry.id);
      }
    }
  }

  return {
    ...current,
    ...(optimisticEntries ? { optimisticEntries } : {}),
    pendingCommandOutputs: undefined,
    pendingFileChangeEntries: undefined,
    pendingReasoningEntries: undefined,
  };
}

function applyBufferedStreamingDeltas(
  current: ThreadSessionEntry,
  buffer: PendingThreadStreamingDeltas
): ThreadSessionEntry {
  let next = current;
  let mutated = false;
  let nextPendingCommandOutputs = current.pendingCommandOutputs;
  let nextPendingFileChangeEntries = current.pendingFileChangeEntries;
  let nextPendingReasoningEntries = current.pendingReasoningEntries;

  if (buffer.commandOutputs && buffer.commandOutputs.size > 0) {
    let commandMap: Map<string, string> | undefined;
    for (const [itemId, chunks] of buffer.commandOutputs) {
      if (chunks.length === 0) {
        continue;
      }
      let found = false;
      for (let index = next.optimisticEntries.length - 1; index >= 0; index -= 1) {
        const entry = next.optimisticEntries[index];
        if (entry?.type !== "activity") {
          continue;
        }
        const { detailById } = getActivityDetailIndex(entry);
        const expanded = detailById.get(`${itemId}-1`);
        if (
          detailById.has(itemId)
          || (expanded?.command !== undefined && canHaveCommandActions(expanded))
        ) {
          found = true;
          break;
        }
      }
      if (
        !found
        && findInProgressReplayActivityForCommand(
          next.response?.replay.entries ?? NO_RESPONSE_ENTRIES,
          itemId,
        )
      ) {
        found = true;
      }
      if (!found) {
        continue;
      }
      const joined = chunks.length === 1 ? chunks[0]! : chunks.join("");
      if (!joined) {
        continue;
      }
      commandMap ??= new Map(nextPendingCommandOutputs);
      commandMap.set(itemId, `${commandMap.get(itemId) ?? ""}${joined}`);
      mutated = true;
    }
    if (commandMap) {
      nextPendingCommandOutputs = commandMap;
    }
  }

  if (buffer.fileChangeOutputs && buffer.fileChangeOutputs.size > 0) {
    let fileChangeMap: Map<string, AppServerThreadActivityEntry> | undefined;
    for (const [entryId, batch] of buffer.fileChangeOutputs) {
      if (batch.deltas.length === 0) {
        continue;
      }
      let matchingIndex = -1;
      for (let index = next.optimisticEntries.length - 1; index >= 0; index -= 1) {
        const entry = next.optimisticEntries[index];
        if (entry?.type === "activity" && entry.id === entryId) {
          matchingIndex = index;
          break;
        }
      }
      if (matchingIndex !== -1) {
        const baseEntry =
          next.optimisticEntries[matchingIndex] as AppServerThreadActivityEntry;
        // Structured `item/fileChange/patchUpdated` snapshots supersede text-parsed
        // `outputDelta` rows on the same entry; keep structured diffs and +/- counts intact.
        if (baseEntry.details.some((detail) => detail.fileDiff !== undefined)) {
          continue;
        }
        // Parse each raw delta independently (never concatenating across separate
        // notifications, which could splice lines lacking trailing newlines), then
        // apply all resulting details in one indexed O(|existing| + |batch|) pass.
        const incomingDetails: AppServerThreadActivityDetail[] = [];
        for (const delta of batch.deltas) {
          if (!delta) {
            continue;
          }
          const parsed = parseFileChangeOutput(delta, entryId);
          for (const detail of parsed) {
            incomingDetails.push(detail);
          }
        }
        if (incomingDetails.length === 0) {
          continue;
        }
        const existing =
          (fileChangeMap ?? nextPendingFileChangeEntries)?.get(entryId) ?? baseEntry;
        const mergedDetails = mergeActivityDetails(existing.details, incomingDetails);
        const updatedEntry: AppServerThreadActivityEntry = {
          ...existing,
          summary: formatChangedFileSummary({
            count: mergedDetails.length,
            prefix: "Changed",
            additions: 0,
            removals: 0,
          }),
          details: mergedDetails,
          ...(existing.turn ?? batch.turn ? { turn: existing.turn ?? batch.turn } : {}),
        };
        fileChangeMap ??= new Map(nextPendingFileChangeEntries);
        fileChangeMap.set(entryId, updatedEntry);
        mutated = true;
      } else {
        let createdEntry: AppServerThreadActivityEntry | undefined;
        const remainingDetails: AppServerThreadActivityDetail[] = [];
        for (const delta of batch.deltas) {
          if (!delta) {
            continue;
          }
          if (!createdEntry) {
            const created = upsertLiveFileChangeEntry(next, {
              delta,
              entryId,
              now: batch.now,
              turn: batch.turn,
            });
            if (created !== next) {
              next = created;
              mutated = true;
              for (let index = next.optimisticEntries.length - 1; index >= 0; index -= 1) {
                const candidate = next.optimisticEntries[index];
                if (candidate?.type === "activity" && candidate.id === entryId) {
                  createdEntry = candidate;
                  break;
                }
              }
            }
            continue;
          }
          const parsed = parseFileChangeOutput(delta, entryId);
          for (const detail of parsed) {
            remainingDetails.push(detail);
          }
        }
        if (createdEntry && remainingDetails.length > 0) {
          const mergedDetails = mergeActivityDetails(createdEntry.details, remainingDetails);
          const updatedEntry: AppServerThreadActivityEntry = {
            ...createdEntry,
            summary: formatChangedFileSummary({
              count: mergedDetails.length,
              prefix: "Changed",
              additions: 0,
              removals: 0,
            }),
            details: mergedDetails,
            ...(createdEntry.turn ?? batch.turn ? { turn: createdEntry.turn ?? batch.turn } : {}),
          };
          fileChangeMap ??= new Map(nextPendingFileChangeEntries);
          fileChangeMap.set(entryId, updatedEntry);
          mutated = true;
        }
      }
    }
    if (fileChangeMap) {
      nextPendingFileChangeEntries = fileChangeMap;
    }
  }

  if (buffer.reasoningDeltas && buffer.reasoningDeltas.size > 0) {
    let reasoningMap: Map<string, AppServerThreadReasoningEntry> | undefined;
    for (const [itemId, batch] of buffer.reasoningDeltas) {
      if (batch.ops.length === 0) {
        continue;
      }
      let matchingIndex = -1;
      for (let index = next.optimisticEntries.length - 1; index >= 0; index -= 1) {
        const entry = next.optimisticEntries[index];
        if (entry?.type === "reasoning" && entry.id === itemId) {
          matchingIndex = index;
          break;
        }
      }
      let existing: AppServerThreadReasoningEntry | undefined =
        (reasoningMap ?? nextPendingReasoningEntries)?.get(itemId)
        ?? (matchingIndex !== -1
          ? (next.optimisticEntries[matchingIndex] as AppServerThreadReasoningEntry)
          : undefined);
      if (
        !existing
        && next.response?.replay.entries
        && getReplayActivityIndex(next.response.replay.entries).entryIds.has(itemId)
      ) {
        const replayEntries = next.response.replay.entries;
        for (let index = replayEntries.length - 1; index >= 0; index -= 1) {
          const entry = replayEntries[index];
          if (entry?.type === "reasoning" && entry.id === itemId) {
            existing = entry;
            break;
          }
        }
      }

      let updated = existing;
      for (const op of batch.ops) {
        const notification: CodexReasoningDeltaNotification =
          op.kind === "summaryPartAdded"
            ? {
                method: "item/reasoning/summaryPartAdded",
                params: { itemId, summaryIndex: op.summaryIndex },
              }
            : op.kind === "summaryTextDelta"
              ? {
                  method: "item/reasoning/summaryTextDelta",
                  params: {
                    itemId,
                    summaryIndex: op.summaryIndex,
                    delta: op.chunks.length === 1 ? op.chunks[0]! : op.chunks.join(""),
                  },
                }
              : {
                  method: "item/reasoning/textDelta",
                  params: {
                    itemId,
                    contentIndex: op.contentIndex,
                    delta: op.chunks.length === 1 ? op.chunks[0]! : op.chunks.join(""),
                  },
                };
        updated = applyCodexReasoningDelta(updated, notification, {
          now: batch.now,
          turn: batch.turn,
        });
      }
      if (!updated || updated === existing) {
        continue;
      }

      if (matchingIndex !== -1) {
        const sequence =
          readRendererSequence(existing)
          ?? readRendererSequence(next.optimisticEntries[matchingIndex]);
        const sequencedEntry =
          typeof sequence === "number"
            ? withRendererSequence(updated, sequence)
            : updated;
        if (
          typeof sequence === "number"
          && next.pendingAssistantMessage?.phase === "final"
          && (readRendererSequence(next.pendingAssistantMessage) ?? -1) <= sequence
        ) {
          const bumpedSequence = Math.max(next.nextLiveEntrySequence, sequence + 1);
          next = {
            ...next,
            nextLiveEntrySequence: bumpedSequence + 1,
            pendingAssistantMessage: withRendererSequence(
              next.pendingAssistantMessage,
              bumpedSequence,
            ),
          };
        }
        reasoningMap ??= new Map(nextPendingReasoningEntries);
        reasoningMap.set(itemId, sequencedEntry);
        mutated = true;
      } else {
        // Keep an open final assistant bubble pending when a mid-response reasoning
        // block arrives, so subsequent text deltas continue appending to the same
        // bubble and the reasoning block orders ahead of it (matching replay).
        const keepPendingFinalAssistant = next.pendingAssistantMessage?.phase === "final";
        const flushed = keepPendingFinalAssistant
          ? next
          : flushPendingAssistantToOptimistic(next);
        const sequence =
          readRendererSequence(existing) ?? flushed.nextLiveEntrySequence;
        const sequencedEntry = withRendererSequence(updated, sequence);
        let nextPendingAssistantMessage = flushed.pendingAssistantMessage;
        let nextLiveEntrySequence = Math.max(flushed.nextLiveEntrySequence, sequence + 1);
        if (
          nextPendingAssistantMessage?.phase === "final"
          && (readRendererSequence(nextPendingAssistantMessage) ?? -1) <= sequence
        ) {
          const bumpedSequence = nextLiveEntrySequence;
          nextPendingAssistantMessage = withRendererSequence(
            nextPendingAssistantMessage,
            bumpedSequence,
          );
          nextLiveEntrySequence = bumpedSequence + 1;
        }
        next = {
          ...flushed,
          expectOwnUpdate: true,
          interacted: true,
          lastTouchedAt: batch.now,
          nextLiveEntrySequence,
          optimisticEntries: [...flushed.optimisticEntries, sequencedEntry],
          pendingAssistantMessage: nextPendingAssistantMessage,
        };
        mutated = true;
      }
    }
    if (reasoningMap) {
      nextPendingReasoningEntries = reasoningMap;
    }
  }

  if (!mutated) {
    return current;
  }

  return {
    ...next,
    expectOwnUpdate: true,
    interacted: true,
    lastTouchedAt: Math.max(next.lastTouchedAt, buffer.lastTouchedAt),
    ...(nextPendingCommandOutputs !== next.pendingCommandOutputs
      ? { pendingCommandOutputs: nextPendingCommandOutputs }
      : {}),
    ...(nextPendingFileChangeEntries !== next.pendingFileChangeEntries
      ? { pendingFileChangeEntries: nextPendingFileChangeEntries }
      : {}),
    ...(nextPendingReasoningEntries !== next.pendingReasoningEntries
      ? { pendingReasoningEntries: nextPendingReasoningEntries }
      : {}),
  };
}

function messageMatchesOptimisticEntry(
  message: AppServerThreadMessage & { turn?: AppServerThreadTurnMetadata },
  entry: AppServerThreadMessageEntry,
  options: { allowImageUrlMismatch?: boolean } = {}
): boolean {
  if (!messageEchoesOptimisticEntry(message, entry)) {
    return false;
  }

  const entryImages = (entry.parts ?? []).filter((part) => part.type === "image");
  if (entryImages.length === 0) {
    return true;
  }

  const messageImages = (message.parts ?? []).filter((part) => part.type === "image");
  if (
    options.allowImageUrlMismatch &&
    messageImages.length === entryImages.length
  ) {
    return true;
  }

  return (
    messageImages.length === entryImages.length &&
    entryImages.every((image, index) => messageImages[index]?.url === image.url)
  );
}

function messageEchoesOptimisticEntry(
  message: AppServerThreadMessage & { turn?: AppServerThreadTurnMetadata },
  entry: AppServerThreadMessageEntry
): boolean {
  // A send bound to its turn is echoed only by a message of that turn. A
  // later send may repeat its text.
  const sentTurnId = readSentTurnId(entry);
  if (sentTurnId && message.turn?.id && message.turn.id !== sentTurnId) {
    return false;
  }
  // A bound send opened its turn, and a steer only joins one, even when the
  // operator steers with the prompt's own words.
  if (sentTurnId && isSteeredMessage(message)) {
    return false;
  }
  return (
    messageTextMatchesEntry(message, entry)
    || (message.role === entry.role && messageEchoesSentTurn(message, entry))
  );
}

// The pending copy a message echoes. The send's turn, when bound, outranks a
// pending copy that only repeats its text.
function findOptimisticEcho<T extends AppServerThreadEntry>(
  message: AppServerThreadMessageEntry,
  entries: T[],
): (T & AppServerThreadMessageEntry) | undefined {
  const echoes = (entry: T): entry is T & AppServerThreadMessageEntry =>
    entry.type === "message" && message.role === entry.role;
  return entries.find((entry): entry is T & AppServerThreadMessageEntry =>
    echoes(entry) && messageEchoesSentTurn(message, entry))
    ?? entries.find((entry): entry is T & AppServerThreadMessageEntry =>
      echoes(entry) && messageEchoesOptimisticEntry(message, entry));
}

function messageTextMatchesEntry(
  message: AppServerThreadMessage,
  entry: AppServerThreadMessageEntry
): boolean {
  return (
    message.role === entry.role
    && normalizeComposerFileReferenceText(message.text) ===
      normalizeComposerFileReferenceText(entry.text)
  );
}

/**
 * The turn an optimistic user message opened, as the owner's `startTurn`
 * response named it. Renderer-local: it lives only on the pending copy and
 * never reaches the owner.
 */
type SentTurnBinding = { sentTurnId?: string };

function readSentTurnId(entry: AppServerThreadMessageEntry): string | undefined {
  return (entry as AppServerThreadMessageEntry & SentTurnBinding).sentTurnId;
}

/**
 * A user message the owner accepted into a turn that was already running.
 * Renderer-local: copied from the live item's `steered` flag onto the
 * owner's copy so echo matching can tell it from the message that opened
 * the turn.
 */
type SteeredMessageMarker = { steered?: true };

function isSteeredMessage(message: AppServerThreadMessage): boolean {
  return (message as AppServerThreadMessage & SteeredMessageMarker).steered === true;
}

/**
 * Text is not the identity of a sent message. The send path may rewrite it
 * before the owner records it: a federation viewer names itself on every bare
 * thread link (`qualifyThreadLinks`). The turn the send started survives
 * that, and only the sent message opens it. A steer is never bound, so its
 * own pending copy cannot claim a later message. A steered owner copy is in
 * the sent turn too, but it did not open it, so it cannot claim the send's
 * pending copy either: ACP backends publish no live item for the prompt, so
 * that copy is still waiting when the first steer lands.
 */
function messageEchoesSentTurn(
  message: AppServerThreadMessage & { turn?: AppServerThreadTurnMetadata },
  entry: AppServerThreadMessageEntry,
): boolean {
  const sentTurnId = readSentTurnId(entry);
  return Boolean(
    sentTurnId
    && message.role === "user"
    && message.id !== entry.id
    && !message.id.startsWith("optimistic-")
    && !isSteeredMessage(message)
    && message.turn?.id === sentTurnId
  );
}

type LaunchpadMessageCandidate = {
  entry: AppServerThreadMessageEntry;
  turnId?: string;
};

function buildLaunchpadMessageCandidate(params: {
  optimisticActiveTurnId?: string;
  optimisticUserMessage: NonNullable<
    NavigationThreadSummary["optimisticUserMessage"]
  >;
  threadKey: string;
}): LaunchpadMessageCandidate {
  const entry: AppServerThreadMessageEntry & SentTurnBinding = {
    type: "message",
    id: `optimistic-launchpad-${params.threadKey}`,
    role: "user",
    text: params.optimisticUserMessage.text,
    parts: [
      ...(params.optimisticUserMessage.text
        ? [{ type: "text" as const, text: params.optimisticUserMessage.text }]
        : []),
      ...(params.optimisticUserMessage.imageParts ?? []),
    ],
    createdAt: params.optimisticUserMessage.createdAt ?? Date.now(),
    // The launchpad prompt opened this turn on the owner.
    ...(params.optimisticActiveTurnId
      ? { sentTurnId: params.optimisticActiveTurnId }
      : {}),
  };
  return {
    entry,
    turnId: params.optimisticActiveTurnId,
  };
}

function matchesAuthoritativeLaunchpadMessage(
  message: AppServerThreadMessageEntry,
  candidate: LaunchpadMessageCandidate
): boolean {
  if (
    candidate.turnId
    && message.turn?.id
    && message.turn.id !== candidate.turnId
  ) {
    return false;
  }

  return messageMatchesOptimisticEntry(message, candidate.entry, {
    allowImageUrlMismatch: true,
  });
}

function hasAuthoritativeLaunchpadMessageProjection(params: {
  candidate: LaunchpadMessageCandidate;
  entries: AppServerThreadEntry[];
  messages: AppServerThreadMessage[];
  reconciledMessageId?: string;
}): boolean {
  if (params.reconciledMessageId) {
    return params.messages.some(
      (message) => message.id === params.reconciledMessageId
    );
  }

  const messageEntriesById = new Map<string, AppServerThreadMessageEntry>();
  for (const entry of params.entries) {
    if (entry.type === "message") {
      messageEntriesById.set(entry.id, entry);
    }
  }

  return params.messages.some((message) => {
    if (
      !messageMatchesOptimisticEntry(message, params.candidate.entry, {
        allowImageUrlMismatch: true,
      })
    ) {
      return false;
    }

    const matchingEntry = messageEntriesById.get(message.id);
    if (!matchingEntry) {
      // A message without its renderable entry is the split-hydration case
      // this placeholder bridges. Once an entry exists, its turn disambiguates
      // identical text submitted by a different turn.
      return true;
    }
    if (
      params.candidate.turnId
      && matchingEntry.turn?.id !== params.candidate.turnId
    ) {
      return false;
    }

    return matchesAuthoritativeLaunchpadMessage(
      matchingEntry,
      params.candidate,
    );
  });
}

function mergeCompletedUserMessageWithOptimisticEntry(
  message: AppServerThreadMessageEntry,
  optimisticEntries: AppServerThreadEntry[]
): AppServerThreadMessageEntry {
  const optimisticEntry = message.role === "user"
    ? findOptimisticEcho(message, optimisticEntries)
    : undefined;
  if (!optimisticEntry) {
    return message;
  }
  // The acknowledged send keeps its place in the observed live order.
  const merged = mergeCompletedUserMessagePresentation(message, optimisticEntry);
  const sequence = readRendererSequence(optimisticEntry);
  return typeof sequence === "number" && readRendererSequence(merged) === undefined
    ? withRendererSequence(merged, sequence)
    : merged;
}

function mergeCompletedUserMessagePresentation(
  message: AppServerThreadMessageEntry,
  optimisticEntry: AppServerThreadMessageEntry,
): AppServerThreadMessageEntry {
  const preservePresentation = shouldPreserveOptimisticMessagePresentation(
    message,
    optimisticEntry,
  );
  const optimisticImageParts = optimisticEntry.parts?.some(
    (part) => part.type === "image",
  );
  if (!preservePresentation && !optimisticImageParts) {
    return message;
  }

  return {
    ...message,
    ...(preservePresentation ? { text: optimisticEntry.text } : {}),
    ...(optimisticEntry.parts ? { parts: optimisticEntry.parts } : {}),
    createdAt: message.startedAtMs ?? message.completedAtMs ?? optimisticEntry.createdAt ?? message.createdAt,
  };
}

function isOptimisticUserMessageEntry(
  entry: AppServerThreadEntry
): entry is AppServerThreadMessageEntry {
  return (
    entry.type === "message" &&
    entry.role === "user" &&
    isPendingEntryId(entry.id)
  );
}

function findPromotedOptimisticUserMessageEntry(
  response: AppServerReadThreadResponse | undefined,
  message: AppServerThreadMessageEntry
): AppServerThreadMessageEntry | undefined {
  // Promoted optimistic entries were moved into the replay ahead of an earlier
  // assistant message. A mid-turn steer joining the turn must not claim or
  // remove an earlier promoted opening prompt that shares its text.
  if (isSteeredMessage(message)) {
    return undefined;
  }
  return findOptimisticEcho(
    message,
    response?.replay.entries.filter(isOptimisticUserMessageEntry) ?? [],
  );
}

function mergeCompletedUserMessageWithPromotedOptimisticEntry(
  message: AppServerThreadMessageEntry,
  response: AppServerReadThreadResponse | undefined
): AppServerThreadMessageEntry {
  const optimisticEntry = findPromotedOptimisticUserMessageEntry(response, message);
  if (!optimisticEntry) {
    return message;
  }

  const preservePresentation = shouldPreserveOptimisticMessagePresentation(
    message,
    optimisticEntry,
  );
  const optimisticImageParts = optimisticEntry.parts?.some(
    (part) => part.type === "image"
  )
    ? optimisticEntry.parts
    : undefined;

  const merged: AppServerThreadMessageEntry = {
    ...message,
    ...(preservePresentation ? { text: optimisticEntry.text } : {}),
    ...(optimisticImageParts ? { parts: optimisticImageParts } : {}),
    createdAt: message.startedAtMs ?? message.completedAtMs ?? optimisticEntry.createdAt ?? message.createdAt,
  };
  const sequence = readRendererSequence(optimisticEntry);
  return typeof sequence === "number" && readRendererSequence(merged) === undefined
    ? withRendererSequence(merged, sequence)
    : merged;
}

function removePromotedOptimisticUserMessage(
  response: AppServerReadThreadResponse | undefined,
  completedUserMessage: AppServerThreadMessageEntry
): AppServerReadThreadResponse | undefined {
  if (!response) {
    return response;
  }

  const optimisticEntry = findPromotedOptimisticUserMessageEntry(
    response,
    completedUserMessage
  );
  if (!optimisticEntry) {
    return response;
  }

  const entries = response.replay.entries.filter(
    (entry) => entry.id !== optimisticEntry.id
  );
  const messages = response.replay.messages.filter(
    (message) => message.id !== optimisticEntry.id
  );

  if (
    entries.length === response.replay.entries.length &&
    messages.length === response.replay.messages.length
  ) {
    return response;
  }

  return {
    ...response,
    replay: {
      ...response.replay,
      entries,
      messages,
    },
  };
}

function findAuthoritativeUserMessageForOptimisticEntry(params: {
  entry: AppServerThreadMessageEntry;
  response: AppServerReadThreadResponse | undefined;
  turnId: string | undefined;
}): AppServerThreadMessageEntry | undefined {
  if (!params.turnId) {
    return undefined;
  }

  return params.response?.replay.entries.find(
    (entry): entry is AppServerThreadMessageEntry =>
      entry.type === "message"
      && entry.role === "user"
      && !isPendingEntryId(entry.id)
      && entry.turn?.id === params.turnId
      && messageMatchesOptimisticEntry(entry, params.entry, {
        allowImageUrlMismatch: true,
      })
  );
}

function appendMessageEntries(
  response: AppServerReadThreadResponse | undefined,
  params: {
    backend: NavigationThreadSummary["source"];
    threadId: NavigationThreadSummary["id"];
  },
  entries: AppServerThreadMessageEntry[]
): AppServerReadThreadResponse {
  const baseResponse = response ?? buildEmptyResponse(params);
  const nextMessages: AppServerThreadMessage[] = entries.map(
    ({ type: _type, ...message }) => message
  );
  let lastUserMessage = baseResponse.replay.lastUserMessage;
  let lastAssistantMessage = baseResponse.replay.lastAssistantMessage;

  for (const message of nextMessages) {
    if (message.role === "user") {
      lastUserMessage = message.text;
      continue;
    }

    lastAssistantMessage = message.text;
  }

  return {
    ...baseResponse,
    fetchedAt: Date.now(),
    replay: {
      ...baseResponse.replay,
      entries: mergeTranscriptEntries(baseResponse.replay.entries, entries),
      messages: mergeTranscriptMessages(baseResponse.replay.messages, nextMessages),
      lastUserMessage,
      lastAssistantMessage,
    },
  };
}

function appendThreadEntries(
  response: AppServerReadThreadResponse | undefined,
  params: {
    backend: NavigationThreadSummary["source"];
    threadId: NavigationThreadSummary["id"];
  },
  entries: AppServerThreadEntry[]
): AppServerReadThreadResponse {
  const baseResponse = response ?? buildEmptyResponse(params);
  return {
    ...baseResponse,
    fetchedAt: Date.now(),
    replay: {
      ...baseResponse.replay,
      entries: mergeTranscriptEntries(baseResponse.replay.entries, entries),
    },
  };
}

function appendPendingAssistantMessage(
  response: AppServerReadThreadResponse | undefined,
  params: {
    backend: NavigationThreadSummary["source"];
    threadId: NavigationThreadSummary["id"];
  },
  optimisticEntries: AppServerThreadMessageEntry[],
  pendingAssistantMessage: AppServerThreadMessageEntry | undefined
): AppServerReadThreadResponse | undefined {
  if (!pendingAssistantMessage) {
    return response;
  }

  return appendMessageEntries(response, params, [
    ...optimisticEntries,
    pendingAssistantMessage,
  ]);
}

const LIVE_COMPACTION_IN_PROGRESS_LABEL = "Summarizing conversation history";

function readItemText(item: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = item?.[key];
  return typeof value === "string" && value ? value : undefined;
}

/** Spellings match the Codex owner's `normalizeContextCompactionStatus`. */
function liveCompactionStatus(
  value: string | undefined,
): NonNullable<AppServerThreadActivityEntry["status"]> {
  const normalized = value?.trim().replace(/[-_\s]/g, "").toLowerCase();
  if (normalized === "inprogress" || normalized === "running" || normalized === "started") {
    return "in_progress";
  }
  if (normalized === "failed" || normalized === "error") {
    return "failed";
  }
  if (
    normalized === "cancelled"
    || normalized === "canceled"
    || normalized === "interrupted"
    || normalized === "aborted"
  ) {
    return "cancelled";
  }
  return "completed";
}

/** The detail text a compaction item carries itself, without a fallback. */
function liveCompactionDetailText(
  backend: string,
  item: Record<string, unknown> | undefined,
): string | undefined {
  if (backend === "claude") {
    return readItemText(item, "text");
  }
  return readItemText(item, "error")
    ?? readItemText(item, "summary")
    ?? readItemText(item, "message")
    ?? readItemText(item, "text");
}

/**
 * Build the compaction row each owner's read returns for this live item, so
 * the row shows now and a later read replaces it by id:
 * - Claude's owner stores the boundary as its own row and sends its id and
 *   label.
 * - Codex reads name the row `context-compaction-<item id>`, and the item has
 *   no status of its own.
 * - The ACP normalizer and live mapper share the item's id, status, title,
 *   summary and error.
 */
function liveCompactionEntry(
  backend: string,
  item: Record<string, unknown> | undefined,
  turn: AppServerThreadTurnMetadata | undefined,
): AppServerThreadActivityEntry | undefined {
  const itemId = typeof item?.id === "string" ? item.id : undefined;
  if (!itemId) {
    return undefined;
  }
  const status = liveCompactionStatus(readItemText(item, "status"));
  const summary = backend === "claude"
    ? "Compacted context"
    : readItemText(item, "title")
      ?? (status === "completed"
        ? "Compacted context"
        : status === "failed"
          ? "Context compaction failed"
          : status === "cancelled"
            ? "Context compaction stopped"
            : "Compacting context");
  const label = liveCompactionDetailText(backend, item)
    ?? (backend === "claude"
      ? "Compacted context"
      : status === "completed"
        ? "Older context was summarized"
        : status === "in_progress"
          ? LIVE_COMPACTION_IN_PROGRESS_LABEL
          : summary);
  const id = backend === "codex" ? `context-compaction-${itemId}` : itemId;
  const times = codexItemTimes(item ?? {});
  return {
    type: "activity",
    id,
    ...times,
    createdAt: times.startedAtMs ?? times.completedAtMs ?? Date.now(),
    summary,
    status,
    ...(status === "failed" ? { tone: "warning" as const } : {}),
    details: [{ id: `${id}:detail`, kind: "read", label, status }],
    ...(turn ? { turn } : {}),
  };
}

function reviewEntryFromCompletedItem(params: {
  turnId?: string;
  item?: {
    createdAt?: number;
    created_at?: number;
    id: string;
    type: string;
    review?: string;
    text?: string;
    data?: Record<string, unknown>;
  };
}): AppServerThreadReviewEntry | undefined {
  const item = params.item;
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return undefined;
  }

  const record = item as {
    id?: unknown;
    createdAt?: unknown;
    created_at?: unknown;
    type?: unknown;
    review?: unknown;
    text?: unknown;
    data?: Record<string, unknown>;
  };
  if (record.type !== "enteredReviewMode" && record.type !== "exitedReviewMode") {
    return undefined;
  }

  const times = codexItemTimes(item, params);
  const review =
    typeof record.review === "string"
      ? record.review
      : typeof record.text === "string"
        ? record.text
        : "";
  const displayText =
    record.type === "enteredReviewMode"
      ? review
        ? normalizeReviewDisplayText(review)
        : "Code review started"
      : undefined;
  const fields = reviewFieldsFromItem(record, displayText ?? review);
  const reviewer = normalizeReviewer(record.data?.reviewer);
  const context = normalizeReviewContext(record.data?.context);
  const turn = buildTurnMetadata({
    fallbackId: typeof params.turnId === "string" ? params.turnId : undefined,
    fallbackStatus:
      record.type === "enteredReviewMode" ? "in_progress" : "completed",
  });

  return {
    type: "review",
    id: typeof record.id === "string" ? record.id : `review-${record.type}`,
    ...times,
    ...fields,
    ...(displayText ? { displayText } : {}),
    ...(reviewer ? { reviewer } : {}),
    ...(context ? { context } : {}),
    ...(turn ? { turn } : {}),
    createdAt:
      times.startedAtMs ?? times.completedAtMs ?? normalizeNotificationTimestamp(record.createdAt) ??
      normalizeNotificationTimestamp(record.created_at) ?? Date.now(),
  };
}

function normalizeReviewer(
  value: unknown,
): AppServerThreadReviewEntry["reviewer"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const backend = record.backend;
  if (typeof backend !== "string" || !isAppServerBackendKind(backend)) {
    return undefined;
  }
  const model =
    typeof record.model === "string" && record.model.trim()
      ? record.model.trim()
      : undefined;
  const reasoningEffort =
    typeof record.reasoningEffort === "string" && record.reasoningEffort.trim()
      ? record.reasoningEffort.trim()
      : undefined;
  return {
    backend,
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

/**
 * The registry freezes a review's workspace, branch, and pull request onto the
 * live `item/completed` notification the same way it freezes `reviewer`, so
 * this has to read it back the same way. Without it the provenance row is
 * dropped on the native review path even though the main process put it on the
 * wire.
 *
 * `pullRequest: null` is load-bearing and survives: it means the branch was
 * checked and carried no pull request, which the card renders differently from
 * an absent field.
 */
function normalizeReviewContext(
  value: unknown,
): AppServerThreadReviewEntry["context"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const workspacePath = readTrimmedString(record.workspacePath);
  if (!workspacePath) {
    return undefined;
  }
  const projectLabel = readTrimmedString(record.projectLabel);
  const repositoryPath = readTrimmedString(record.repositoryPath);
  const gitBranch = readTrimmedString(record.gitBranch);
  const baseBranch = readTrimmedString(record.baseBranch);
  const pullRequest = normalizeReviewPullRequest(record.pullRequest);
  const pullRequests = Array.isArray(record.pullRequests)
    ? record.pullRequests.flatMap((value) => {
        const reviewed = normalizeReviewPullRequest(value);
        return reviewed ? [reviewed] : [];
      })
    : [];
  const headCommit = readTrimmedString(record.headCommit);
  const baseCommit = readTrimmedString(record.baseCommit);
  const reviewedTree = readTrimmedString(record.reviewedTree);
  const snapshot = record.pullRequestSnapshot as Record<string, unknown> | undefined;
  const snapshotPr = snapshot && normalizeReviewPullRequest(snapshot.pullRequest);
  const pullRequestSnapshot = snapshot && snapshotPr
    && typeof snapshot.baseCommit === "string"
    && typeof snapshot.headCommit === "string"
    && typeof snapshot.mergeBaseCommit === "string"
    && typeof snapshot.capturedAt === "number"
    ? {
        pullRequest: snapshotPr,
        baseCommit: snapshot.baseCommit,
        headCommit: snapshot.headCommit,
        mergeBaseCommit: snapshot.mergeBaseCommit,
        capturedAt: snapshot.capturedAt,
      }
    : undefined;
  return {
    workspacePath,
    ...(projectLabel ? { projectLabel } : {}),
    ...(repositoryPath ? { repositoryPath } : {}),
    ...(gitBranch ? { gitBranch } : {}),
    ...(baseBranch ? { baseBranch } : {}),
    ...(headCommit ? { headCommit } : {}),
    ...(baseCommit ? { baseCommit } : {}),
    ...(reviewedTree ? { reviewedTree } : {}),
    ...(pullRequestSnapshot ? { pullRequestSnapshot } : {}),
    ...(record.pullRequest === null || pullRequest
      ? { pullRequest: pullRequest ?? null }
      : {}),
    ...(pullRequests.length > 0 ? { pullRequests } : {}),
  };
}

function normalizeReviewPullRequest(
  value: unknown,
): NonNullable<AppServerThreadReviewEntry["context"]>["pullRequest"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const provider = readTrimmedString(record.provider);
  const org = readTrimmedString(record.org);
  const repo = readTrimmedString(record.repo);
  const url = readTrimmedString(record.url);
  const number = record.number;
  if (
    !provider
    || !org
    || !repo
    || !url
    || typeof number !== "number"
    || !Number.isFinite(number)
  ) {
    return undefined;
  }
  const title = readTrimmedString(record.title);
  const headRefName = readTrimmedString(record.headRefName);
  const baseRefName = readTrimmedString(record.baseRefName);
  return {
    provider,
    org,
    repo,
    number,
    url,
    ...(title ? { title } : {}),
    ...(headRefName ? { headRefName } : {}),
    ...(baseRefName ? { baseRefName } : {}),
  };
}

function readTrimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Exported for its live-message test. */
export function messageContentFromUserItem(item: Record<string, unknown>): {
  parts?: AppServerThreadMessageEntry["parts"];
  text: string;
} {
  type MessagePart = NonNullable<AppServerThreadMessageEntry["parts"]>[number];
  const content = Array.isArray(item.content) ? item.content : [];
  // Codex echoes PwrAgent's generated file list; keep its declared types for
  // the mention parts and leave its text out of the operator's message.
  const fileReferenceMimeTypes = new Map<string, string>();
  for (const part of content) {
    const record = part && typeof part === "object" && !Array.isArray(part)
      ? part as Record<string, unknown> : undefined;
    if (record?.type === "text" && typeof record.text === "string"
      && isCodexFileReferencePreamble(record.text)) {
      for (const [filePath, mimeType] of codexFileReferenceMimeTypes(record.text)) {
        fileReferenceMimeTypes.set(filePath, mimeType);
      }
    }
  }
  const parts: MessagePart[] = content
    .map((part): MessagePart | undefined => {
      if (!part || typeof part !== "object" || Array.isArray(part)) {
        return undefined;
      }

      const record = part as Record<string, unknown>;
      if (record.type === "text" && typeof record.text === "string") {
        return isCodexFileReferencePreamble(record.text)
          ? undefined
          : { type: "text", text: record.text };
      }
      const audio = codexAudioFilePart(record);
      if (audio) return audio;
      if (record.type === "mention") {
        return codexMentionFilePart(record, fileReferenceMimeTypes);
      }
      if (record.type === "file" && typeof record.name === "string" && record.name) {
        return {
          type: "file",
          name: record.name,
          ...(typeof record.mimeType === "string" && record.mimeType
            ? { mimeType: record.mimeType } : {}),
          ...(typeof record.sizeBytes === "number" && Number.isFinite(record.sizeBytes)
            ? { sizeBytes: record.sizeBytes } : {}),
          ...(typeof record.path === "string" && record.path ? { path: record.path } : {}),
        };
      }

      const imageUrl =
        typeof record.url === "string"
          ? record.url
          : typeof record.image_url === "string"
            ? record.image_url
            : undefined;
      if (
        imageUrl &&
        (record.type === "image" ||
          record.type === "input_image" ||
          record.type === "image_url")
      ) {
        const alt =
          typeof record.alt === "string"
            ? record.alt
            : typeof record.name === "string"
              ? record.name
              : undefined;
        return {
          type: "image",
          url: imageUrl,
          ...(alt ? { alt } : {}),
        };
      }

      return codexFileImagePlaceholder(record);
    })
    .filter((part): part is MessagePart => Boolean(part));
  const text =
    parts
      .filter((part): part is Extract<MessagePart, { type: "text" }> => part.type === "text")
      .map((part) => part.text.trim())
      .filter(Boolean)
      .join("\n\n") ||
    (typeof item.text === "string" ? item.text.trim() : "");

  return {
    ...(parts.length > 0 ? { parts } : {}),
    text,
  };
}

function userMessageEntryFromItem(params: {
  turnId?: string;
  rootTurnId?: string | null;
  item?: {
    id?: string;
    type?: string;
    content?: unknown;
    text?: unknown;
  };
}, retainedEntries: AppServerThreadEntry[], knownTurnRootIds?: ReadonlyMap<string, string>): AppServerThreadMessageEntry | undefined {
  const item = params.item;
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return undefined;
  }

  const record = item as Record<string, unknown>;
  if (record.type !== "userMessage") {
    return undefined;
  }

  const content = messageContentFromUserItem(record);
  if (!content.text && !content.parts?.length) {
    return undefined;
  }

  const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
  const origin = threadMessageOriginFromUnknown(record.origin);
  const id = typeof record.id === "string" ? record.id : `user-${Date.now()}`;
  const retainedMessage = retainedEntries.find((entry) =>
    entry.type === "message" && entry.role === "user" && entry.id === id,
  );
  const times = { ...codexItemTimes(retainedMessage ?? {}), ...codexItemTimes(record, params) };
  const knownRootTurnId =
    (turnId ? knownTurnRootIds?.get(turnId) : undefined)
    ?? (typeof retainedMessage?.turn?.rootTurnId === "string"
      ? retainedMessage.turn.rootTurnId
      : undefined);
  const fallbackRootTurnId =
    typeof params.rootTurnId === "string"
      ? params.rootTurnId
      : knownRootTurnId
        ?? (params.rootTurnId === null ? null : retainedMessage?.turn?.rootTurnId);
  const turn = buildTurnMetadata({
    fallbackId: turnId,
    fallbackRootTurnId,
    fallbackStatus: "in_progress",
  });

  return {
    type: "message",
    id,
    role: "user",
    ...times,
    text: content.text,
    ...(content.parts ? { parts: content.parts } : {}),
    ...(origin ? { origin } : {}),
    ...(turn ? { turn } : {}),
    ...(record.steered === true ? { steered: true } satisfies SteeredMessageMarker : {}),
    createdAt:
      times.startedAtMs ?? times.completedAtMs ??
      normalizeNotificationTimestamp(record.createdAt) ??
      normalizeNotificationTimestamp(record.created_at) ??
      normalizeNotificationTimestamp(record.timestamp) ??
      normalizeNotificationTimestamp(record.time) ??
      retainedMessage?.createdAt ??
      Date.now(),
  };
}

function threadMessageOriginFromUnknown(
  value: unknown,
): AppServerThreadMessageOrigin | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record.kind !== "agent"
    && record.kind !== "automation"
    && record.kind !== "messaging"
    && record.kind !== "pwragent"
    && record.kind !== "sub-agent"
  ) {
    return undefined;
  }
  const systemReason =
    record.systemReason === "thread-correspondence"
    || record.systemReason === "monitor-job-suggestion"
    || record.systemReason === "app-restart"
    || record.systemReason === "compaction-recovery"
    || record.systemReason === "auto-compaction"
    || record.systemReason === "thread-handoff"
    || record.systemReason === "dependency-notice"
      ? record.systemReason
      : undefined;
  const correspondenceRevision = systemReason === "thread-correspondence"
    && typeof record.correspondenceRevision === "number"
    && Number.isSafeInteger(record.correspondenceRevision) && record.correspondenceRevision > 0
    ? record.correspondenceRevision : undefined;
  const messaging = threadMessageMessagingOriginFromUnknown(record.messaging);
  const dependencyId =
    record.kind === "pwragent" && typeof record.dependencyId === "string"
      ? record.dependencyId
      : undefined;
  const subAgent =
    record.kind === "sub-agent"
      ? threadMessageSubAgentOriginFromUnknown(record.subAgent)
      : undefined;
  const prAutomation =
    record.kind === "pwragent"
      ? threadMessagePrAutomationOriginFromUnknown(record.prAutomation)
      : undefined;
  const reviewAutoFix =
    record.kind === "pwragent"
      ? threadMessageReviewAutoFixOriginFromUnknown(record.reviewAutoFix)
      : undefined;
  const deliveredMessages = threadMessageDeliveredMessagesFromUnknown(record.deliveredMessages);
  const source = record.sourceThread;
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return {
      kind: record.kind,
      ...(dependencyId ? { dependencyId } : {}),
      ...(systemReason ? { systemReason } : {}),
      ...(correspondenceRevision !== undefined ? { correspondenceRevision } : {}),
      ...(messaging ? { messaging } : {}),
      ...(subAgent ? { subAgent } : {}),
      ...(prAutomation ? { prAutomation } : {}),
      ...(reviewAutoFix ? { reviewAutoFix } : {}),
      ...(deliveredMessages ? { deliveredMessages } : {}),
    };
  }
  const sourceRecord = source as Record<string, unknown>;
  if (
    typeof sourceRecord.backend !== "string"
    || typeof sourceRecord.threadId !== "string"
  ) {
    return {
      kind: record.kind,
      ...(dependencyId ? { dependencyId } : {}),
      ...(systemReason ? { systemReason } : {}),
      ...(correspondenceRevision !== undefined ? { correspondenceRevision } : {}),
      ...(messaging ? { messaging } : {}),
      ...(prAutomation ? { prAutomation } : {}),
      ...(reviewAutoFix ? { reviewAutoFix } : {}),
      ...(deliveredMessages ? { deliveredMessages } : {}),
    };
  }
  // A to-do marker names the thread that raised the card, so it needs one.
  const threadTodo =
    record.kind === "agent"
      ? threadTodoMessageOriginFromUnknown(record.threadTodo)
      : undefined;
  return {
    kind: record.kind,
    ...(dependencyId ? { dependencyId } : {}),
    ...(systemReason ? { systemReason } : {}),
    ...(correspondenceRevision !== undefined ? { correspondenceRevision } : {}),
    sourceThread: {
      backend: sourceRecord.backend as AppServerBackendKind,
      ...(typeof sourceRecord.messageId === "string"
        ? { messageId: sourceRecord.messageId }
        : {}),
      ...(typeof sourceRecord.instanceId === "string"
        ? { instanceId: sourceRecord.instanceId }
        : {}),
      ...(typeof sourceRecord.instanceLabel === "string"
        ? { instanceLabel: sourceRecord.instanceLabel }
        : {}),
      ...(isCelestialIconId(sourceRecord.celestialIcon)
        ? { celestialIcon: sourceRecord.celestialIcon }
        : {}),
      threadId: sourceRecord.threadId,
      ...(typeof sourceRecord.title === "string"
        ? { title: sourceRecord.title }
        : {}),
    },
    ...(threadTodo ? { threadTodo } : {}),
    ...(messaging ? { messaging } : {}),
    ...(subAgent ? { subAgent } : {}),
    ...(prAutomation ? { prAutomation } : {}),
    ...(reviewAutoFix ? { reviewAutoFix } : {}),
    ...(deliveredMessages ? { deliveredMessages } : {}),
  };
}

/**
 * The senders of a combined delivery. Every member must read as a valid
 * origin, or the message shows as one; a member never carries its own list.
 */
function threadMessageDeliveredMessagesFromUnknown(
  value: unknown,
): AppServerThreadMessageOrigin["deliveredMessages"] | undefined {
  if (!Array.isArray(value) || value.length < 2) return undefined;
  const members: NonNullable<AppServerThreadMessageOrigin["deliveredMessages"]> = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const record = item as Record<string, unknown>;
    const origin = threadMessageOriginFromUnknown(record.origin);
    if (
      !origin
      || typeof record.receivedAt !== "number"
      || !Number.isFinite(record.receivedAt)
      || typeof record.inputItemCount !== "number"
      || !Number.isInteger(record.inputItemCount)
      || record.inputItemCount < 0
    ) {
      return undefined;
    }
    const { deliveredMessages: _nested, ...memberOrigin } = origin;
    members.push({ origin: memberOrigin, receivedAt: record.receivedAt, inputItemCount: record.inputItemCount });
  }
  return members;
}

function threadMessageReviewAutoFixOriginFromUnknown(
  value: unknown,
): AppServerThreadMessageOrigin["reviewAutoFix"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.reviewId !== "string"
    || typeof record.findingCount !== "number"
    || !Number.isFinite(record.findingCount)
  ) {
    return undefined;
  }
  return {
    reviewId: record.reviewId,
    findingCount: record.findingCount,
    ...(typeof record.title === "string" ? { title: record.title } : {}),
  };
}

function threadMessagePrAutomationOriginFromUnknown(
  value: unknown,
): AppServerThreadMessageOrigin["prAutomation"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    (record.kind !== "auto-fix" && record.kind !== "watch")
    || typeof record.prKey !== "string"
    || typeof record.prNumber !== "number"
    || typeof record.headSha !== "string"
  ) {
    return undefined;
  }
  const eventKinds = Array.isArray(record.eventKinds)
    ? record.eventKinds.filter(
        (eventKind): eventKind is "ci-failure" | "merge-conflict" =>
          eventKind === "ci-failure" || eventKind === "merge-conflict",
      )
    : undefined;
  return {
    kind: record.kind,
    prKey: record.prKey,
    prNumber: record.prNumber,
    ...(typeof record.prTitle === "string"
      ? { prTitle: record.prTitle }
      : {}),
    ...(typeof record.failedCheckUrl === "string"
      ? { failedCheckUrl: record.failedCheckUrl }
      : {}),
    headSha: record.headSha,
    ...(eventKinds ? { eventKinds } : {}),
    ...(record.outcome === "success"
      || record.outcome === "failure"
      || record.outcome === "merged"
      || record.outcome === "closed"
      || record.outcome === "dequeued"
      ? { outcome: record.outcome }
      : {}),
  };
}

function threadMessageSubAgentOriginFromUnknown(
  value: unknown,
): AppServerThreadMessageOrigin["subAgent"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record.kind !== "monitor"
    || typeof record.monitorId !== "string"
    || typeof record.task !== "string"
    || typeof record.summary !== "string"
    || (
      record.outcome !== "success"
      && record.outcome !== "failure"
      && record.outcome !== "cancelled"
    )
  ) {
    return undefined;
  }
  return {
    kind: "monitor",
    monitorId: record.monitorId,
    task: record.task,
    outcome: record.outcome,
    summary: record.summary,
  };
}

function threadMessageMessagingOriginFromUnknown(
  value: unknown,
): AppServerThreadMessageOrigin["messaging"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const surface = record.surface;
  const actor = record.actor;
  if (
    typeof record.platform !== "string"
    || !isMessagingChannelKind(record.platform)
    || !surface
    || typeof surface !== "object"
    || Array.isArray(surface)
    || !actor
    || typeof actor !== "object"
    || Array.isArray(actor)
  ) {
    return undefined;
  }
  const surfaceRecord = surface as Record<string, unknown>;
  const actorRecord = actor as Record<string, unknown>;
  if (
    typeof surfaceRecord.id !== "string"
    || typeof surfaceRecord.kind !== "string"
    || !isMessagingConversationKind(surfaceRecord.kind)
    || typeof actorRecord.platformUserId !== "string"
  ) {
    return undefined;
  }
  return {
    platform: record.platform,
    ...(typeof record.sourceUrl === "string"
      ? { sourceUrl: record.sourceUrl }
      : {}),
    surface: {
      id: surfaceRecord.id,
      kind: surfaceRecord.kind,
      ...(typeof surfaceRecord.title === "string"
        ? { title: surfaceRecord.title }
        : {}),
      ...(typeof surfaceRecord.parentTitle === "string"
        ? { parentTitle: surfaceRecord.parentTitle }
        : {}),
      ...(typeof surfaceRecord.ancestorTitle === "string"
        ? { ancestorTitle: surfaceRecord.ancestorTitle }
        : {}),
    },
    actor: {
      platformUserId: actorRecord.platformUserId,
      ...(typeof actorRecord.displayName === "string"
        ? { displayName: actorRecord.displayName }
        : {}),
      ...(typeof actorRecord.phoneNumber === "string"
        ? { phoneNumber: actorRecord.phoneNumber }
        : {}),
      ...(typeof actorRecord.username === "string"
        ? { username: actorRecord.username }
        : {}),
    },
  };
}

function isMessagingChannelKind(value: string): value is MessagingChannelKind {
  return [
    "telegram",
    "discord",
    "slack",
    "mattermost",
    "feishu",
    "googlechat",
    "msteams",
    "matrix",
    "irc",
    "imessage",
    "signal",
    "whatsapp",
    "line",
    "zalo",
    "nextcloud-talk",
    "synology-chat",
    "twitch",
    "nostr",
    "qqbot",
    "bluebubbles",
    "tlon",
    "voice-call",
    "custom",
  ].includes(value);
}

function isMessagingConversationKind(
  value: string,
): value is MessagingConversationKind {
  return ["dm", "channel", "thread", "topic"].includes(value);
}

function assistantMessageEntryFromCompletedItem(params: {
  hasRendererImages?: boolean;
  itemParams: AppServerNotification["params"];
  turn: AppServerThreadTurnMetadata | undefined;
}): AppServerThreadMessageEntry | undefined {
  const itemParams = params.itemParams as Record<string, unknown>;
  const item = itemParams.item;
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return undefined;
  }

  const record = item as Record<string, unknown>;
  const itemType =
    typeof record.type === "string"
      ? record.type.replace(/[-_\s]/g, "").toLowerCase()
      : undefined;
  if (
    itemType !== "agentmessage" &&
    itemType !== "assistantmessage" &&
    itemType !== "assistant"
  ) {
    return undefined;
  }

  const text = typeof record.text === "string" ? record.text.trim() : "";
  const citation = codexMemoryCitation(record.memoryCitation);
  if (!text && !params.hasRendererImages && !citation.memoryCitation) {
    return undefined;
  }

  const id =
    typeof record.id === "string" && record.id.trim()
      ? record.id
      : typeof record.itemId === "string" && record.itemId.trim()
        ? record.itemId
        : typeof record.item_id === "string" && record.item_id.trim()
          ? record.item_id
          : typeof itemParams.turnId === "string"
            ? `${itemParams.turnId}:assistant`
            : `assistant-${Date.now()}`;
  const phase = normalizeLiveAssistantMessagePhase(record.phase);
  const origin = threadMessageOriginFromUnknown(record.origin);
  const times = codexItemTimes(record, itemParams);

  return {
    type: "message",
    ...times,
    ...citation,
    id,
    role: "assistant",
    text,
    ...(record.delivery === "async" ? { delivery: "async" as const } : {}),
    ...(record.delivery === "async" && Array.isArray(record.questions)
      ? {
          questions: record.questions.flatMap((value) => {
            if (!value || typeof value !== "object" || Array.isArray(value)) return [];
            const question = value as Record<string, unknown>;
            if (typeof question.title !== "string" || !question.title.trim()) return [];
            return [{
              title: question.title,
              options: question.options === null
                ? null
                : Array.isArray(question.options)
                  && question.options.every((option) => typeof option === "string")
                  ? question.options as string[]
                  : null,
            }];
          }),
        }
      : {}),
    createdAt: times.startedAtMs ?? times.completedAtMs ?? (origin?.systemReason === "thread-correspondence"
      ? normalizeNotificationTimestamp(record.createdAt) : undefined) ?? Date.now(),
    ...(params.turn && (origin?.systemReason !== "thread-correspondence" || typeof itemParams.turnId === "string")
      ? { turn: params.turn } : {}),
    ...(phase ? { phase } : {}),
    ...(origin ? { origin } : {}),
  };
}

/**
 * Projects a completed live assistant-message notification (plus any main-materialized
 * `rendererImageParts`) into a transcript message entry.
 */
export function projectCompletedAssistantMessageEntry(params: {
  itemParams: AppServerNotification["params"];
  rendererImageParts?: AppServerThreadImagePart[];
  turn: AppServerThreadTurnMetadata | undefined;
}): AppServerThreadMessageEntry | undefined {
  const entry = assistantMessageEntryFromCompletedItem({
    hasRendererImages: Boolean(params.rendererImageParts?.length),
    itemParams: params.itemParams,
    turn: params.turn,
  });
  if (entry && params.rendererImageParts?.length) {
    entry.parts = [
      ...(entry.text ? [{ type: "text" as const, text: entry.text }] : []),
      ...params.rendererImageParts,
    ];
  }
  return entry;
}

function isTransientTaskMonitorItem(
  item: Record<string, unknown> | undefined,
): boolean {
  if (!item) {
    return false;
  }

  const data = readRecord(item.data);
  return (
    (data?.source === "pwragent_task_monitor"
      || item.source === "pwragent_task_monitor")
    && (data?.transient === true || item.transient === true)
  );
}

function hasReviewEntryForTurn(
  response: AppServerReadThreadResponse | undefined,
  turnId: string | undefined
): boolean {
  if (!response || !turnId) {
    return false;
  }

  return response.replay.entries.some(
    (entry) => entry.type === "review" && entry.turn?.id === turnId
  );
}

function hasCompletedAssistantMessageForTurn(
  response: AppServerReadThreadResponse | undefined,
  turnId: string | undefined,
  text: string | undefined,
  pendingAssistantMessage?: AppServerThreadMessageEntry
): boolean {
  if (!response || !turnId || !text) {
    return false;
  }

  const normalizedText = normalizeTranscriptText(text);
  const turnMessages = response.replay.entries.filter(
    (entry): entry is AppServerThreadMessageEntry =>
      entry.type === "message" &&
      entry.role === "assistant" &&
      entry.turn?.id === turnId
  );
  if (turnMessages.some(
    (entry) =>
      (!entry.phase || entry.phase === "final") &&
      normalizeTranscriptText(entry.text) === normalizedText
  )) {
    return true;
  }
  // An ACP agent can report the whole turn's text as one output. It repeats
  // the turn's replies in order, with or without separators between them.
  // ACP sends no item/completed for a reply, so the last one is still
  // pending here, and thoughts shown as commentary are not in the output.
  const replies = [
    ...turnMessages,
    ...(pendingAssistantMessage?.turn?.id === turnId ? [pendingAssistantMessage] : []),
  ].filter((entry) => entry.phase !== "commentary");
  const withoutWhitespace = (value: string) => value.replace(/\s+/g, "");
  return (
    replies.length > 0
    && withoutWhitespace(replies.map((entry) => entry.text).join(""))
      === withoutWhitespace(text)
  );
}

function isApprovalRequestNotification(
  notification: { method: string; params: Record<string, unknown> }
): notification is AppServerPendingRequestNotification {
  return (
    SUPPORTED_APPROVAL_REQUEST_METHODS.has(notification.method) &&
    typeof notification.params.requestId === "string"
  );
}

function isRequestUserInputNotification(
  notification: { method: string; params: Record<string, unknown> }
): notification is AppServerToolRequestUserInputNotification {
  return (
    notification.method === "item/tool/requestUserInput" &&
    typeof notification.params.threadId === "string" &&
    typeof notification.params.requestId === "string" &&
    Array.isArray(notification.params.questions)
  );
}

/**
 * A Codex worker or workflow can outlive the turn displaying its card.
 * Its owner resolves or withdraws the request independently.
 */
function pendingCardsAfterTurnEnd(session: Pick<ThreadSessionEntry, "pendingRequest" | "pendingUserInput" | "pendingMcpInteraction">): Pick<
  ThreadSessionEntry,
  "pendingRequest" | "pendingUserInput" | "pendingMcpInteraction" | "pendingStatusText"
> {
  const pendingMcpInteraction = session.pendingMcpInteraction?.workflowApproval ? session.pendingMcpInteraction : undefined;
  const pendingRequest = session.pendingRequest && pendingRequestWaitsOnCodexWorker(session.pendingRequest.params.subAgent)
    ? session.pendingRequest
    : undefined;
  const pendingUserInput = session.pendingUserInput && pendingRequestWaitsOnCodexWorker(session.pendingUserInput.subAgent)
    ? session.pendingUserInput
    : undefined;
  return {
    pendingRequest,
    pendingUserInput,
    pendingMcpInteraction,
    pendingStatusText: pendingRequest ? "Waiting for approval" : pendingUserInput ? "Waiting for input"
      : pendingMcpInteraction ? "Waiting for MCP approval" : undefined,
  };
}

function restoreQuestionnaireState(
  request: AppServerToolRequestUserInputNotification,
  current: PendingQuestionnaireState | undefined,
): PendingQuestionnaireState | undefined {
  // Request identity is scoped to the thread session. Redisplay must keep
  // the operator's answers, current question, and review phase.
  return current?.requestId === request.params.requestId
    ? refreshQuestionnaireOrigin(current, request)
    : createQuestionnaireState(request);
}

function isMcpElicitationNotification(
  notification: { method: string; params: Record<string, unknown> }
): notification is AppServerMcpElicitationRequestNotification {
  return (
    notification.method === "mcpServer/elicitation/request" &&
    typeof notification.params.threadId === "string" &&
    typeof notification.params.requestId === "string" &&
    typeof notification.params.serverName === "string" &&
    typeof notification.params.message === "string" &&
    normalizeMcpElicitationMode(notification.params.mode) !== undefined
  );
}

const TRANSIENT_MESSAGE_SETTLEMENT_METHODS = new Set([
  "item/agentMessage/delta",
  "item/commandExecution/outputDelta",
  "item/completed",
  "item/fileChange/outputDelta",
  "item/fileChange/patchUpdated",
  "item/mcpToolCall/progress",
  "item/reasoning/summaryPartAdded",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/textDelta",
  "item/started",
  "thread/compacted",
  "thread/rewound",
  "turn/cancelled",
  "turn/completed",
  "turn/failed",
  "turn/started",
]);

const MAX_SETTLED_TRANSIENT_MESSAGES = 50;

function settleTransientMessage(
  current: ThreadSessionEntry,
): ThreadSessionEntry {
  if (!current.transientMessage) {
    return current;
  }
  const sequence =
    readRendererSequence(current.transientMessage)
    ?? current.nextLiveEntrySequence;
  const settledTransientMessage = {
    ...current.transientMessage,
    id: `${current.transientMessage.id}:settled:${sequence}`,
  };
  return {
    ...current,
    settledTransientMessages: [
      ...current.settledTransientMessages,
      settledTransientMessage,
    ].slice(-MAX_SETTLED_TRANSIENT_MESSAGES),
    transientMessage: undefined,
  };
}

function transitionTransientMessagesAtBoundary(
  current: ThreadSessionEntry,
  notification: AppServerNotification
): ThreadSessionEntry {
  // A rewind discards the transcript these messages sat in. Compaction keeps
  // it, so compaction only settles the current message, like a boundary.
  if (notification.method === "thread/rewound") {
    if (
      !current.transientMessage &&
      current.settledTransientMessages.length === 0
    ) {
      return current;
    }
    return {
      ...current,
      settledTransientMessages: [],
      transientMessage: undefined,
    };
  }

  if (
    !current.transientMessage ||
    notification.method === "item/transientMessage/updated"
  ) {
    return current;
  }

  const statusType =
    notification.method === "thread/status/changed" &&
    typeof notification.params.status === "object" &&
    notification.params.status !== null &&
    "type" in notification.params.status
      ? notification.params.status.type
      : undefined;
  const isBoundary =
    TRANSIENT_MESSAGE_SETTLEMENT_METHODS.has(notification.method) ||
    isApprovalRequestNotification(notification) ||
    isRequestUserInputNotification(notification) ||
    isMcpElicitationNotification(notification) ||
    isInactiveThreadStatus(statusType);
  if (!isBoundary) {
    return current;
  }

  const notificationTurnId = readNotificationTurnId(notification);
  const transientTurnId = current.transientMessage.turn?.id;
  if (
    notification.method !== "turn/started" &&
    notification.method !== "thread/compacted" &&
    notification.method !== "thread/rewound" &&
    statusType !== "idle" &&
    notificationTurnId &&
    transientTurnId &&
    notificationTurnId !== transientTurnId
  ) {
    return current;
  }

  return settleTransientMessage(current);
}

function readCompletedTurnText(
  notification: AppServerPendingRequestNotification | AppServerReadThreadResponse["backend"] | unknown
): string | undefined {
  if (
    typeof notification !== "object" ||
    notification === null ||
    !("turn" in notification)
  ) {
    return undefined;
  }

  return finalTurnOutputText((notification as { turn?: { output?: unknown } }).turn?.output);
}

function didHydrateCompletedTurn(
  previousResponse: AppServerReadThreadResponse | undefined,
  nextResponse: AppServerReadThreadResponse
): boolean {
  const previousMessages = previousResponse?.replay.messages.length ?? 0;
  const previousEntries = previousResponse?.replay.entries.length ?? 0;

  return (
    nextResponse.replay.messages.length > previousMessages ||
    nextResponse.replay.entries.length > previousEntries ||
    nextResponse.replay.lastAssistantMessage !==
      previousResponse?.replay.lastAssistantMessage
  );
}

/** Commands still running for the selected thread after its turn ended. */
export type AgentCommandsStatus = {
  count: number;
  /** Set only when exactly one listed command is running. */
  command?: string;
};

export function useThreadSessionState(params: {
  desktopApi?: DesktopApi;
  initialHistoryLimit?: number;
  readReason?: "thread-view" | "star-map-card";
  retainedRemoteThreads?: NavigationThreadSummary[];
  suspended?: boolean;
  thread?: NavigationThreadSummary;
}): {
  backgroundTerminals: BackgroundTerminalView[];
  backgroundTerminalsError?: string;
  stoppingBackgroundTerminal?: string;
  stopBackgroundTerminal: (terminal: BackgroundTerminalView) => Promise<void>;
  activeTurnConfirmed: boolean;
  activeTurnId?: string;
  activeTurnStartedAt?: number;
  addOptimisticUserMessage: (
    text: string,
    imageParts?: AppServerThreadImagePart[],
    turnId?: string,
  ) => string;
  addOptimisticReviewEntry: (displayText: string) => string;
  beginReviewSubmission: () => (() => void) | undefined;
  bindOptimisticReviewEntryToTurn: (id: string, turnId: string) => void;
  /**
   * Names the turn a pending user message started, from the owner's
   * `startTurn` response. Call it only for a send that opened that turn.
   */
  bindOptimisticUserMessageToTurn: (id: string, turnId: string) => void;
  clearPendingRequest: (requestId: string, nextStatus?: string) => void;
  entries: AppServerThreadEntry[];
  error?: string;
  readFailure?: TranscriptReadFailure;
  expandedTranscriptActivityIds: string[];
  expandedTranscriptWorkPhaseGroupIds: string[];
  initialLoadDurationMs?: number;
  loading: boolean;
  loadingMore: boolean;
  loadOlder: () => Promise<void>;
  reload: () => Promise<void>;
  loadDetails: () => Promise<void>;
  /**
   * Reads a thread's transcript ahead of selection, as a sidebar hover does,
   * so opening it draws the transcript at once. Does nothing for the selected
   * thread, a thread already cached or loading, or while a read-ahead runs.
   */
  prefetch: (thread: NavigationThreadSummary) => void;
  messages: AppServerThreadMessage[];
  autoCompaction?: ThreadAutoCompactionStatus;
  turnRecovery?: AppServerThreadTurnRecoveryStatus;
  contextWindow?: ThreadContextWindowState;
  pendingAssistantMessage?: AppServerThreadMessageEntry;
  pendingMcpInteraction?: PendingMcpInteractionState;
  pendingRequest?: AppServerPendingRequestNotification;
  pendingUserInput?: PendingQuestionnaireState;
  pendingStatusText?: string;
  transientMessage?: AppServerTransientThreadMessageEntry;
  transientMessages: AppServerTransientThreadMessageEntry[];
  runningTurnUsageText?: string;
  approvalRequestThreadKeys: Record<string, boolean>;
  inputRequestThreadKeys: Record<string, boolean>;
  removeOptimisticMessage: (id: string) => void;
  renderedTranscriptEntryLimit?: number;
  response?: AppServerReadThreadResponse;
  setActiveTurnId: (
    turnId?: string,
    options?: { expectedTurnId?: string; onlyIfUnconfirmed?: boolean; clearPendingStatus?: boolean },
  ) => void;
  upsertLiveTranscriptEntry: (entry: AppServerThreadEntry) => void;
  updatePendingUserInput: (
    requestId: string,
    updater: (state: PendingQuestionnaireState) => PendingQuestionnaireState
  ) => void;
  updatePendingMcpInteraction: (
    requestId: string,
    updater: (state: PendingMcpInteractionState) => PendingMcpInteractionState
  ) => void;
  setPendingStatusText: (
    status?: string,
    options?: {
      expectedTurnId?: string;
      preserveActiveTurn?: boolean;
      restoreActiveTurnStatus?: boolean;
    },
  ) => void;
  setExpandedTranscriptActivityIds: (activityIds: string[]) => void;
  setExpandedTranscriptWorkPhaseGroupIds: (groupIds: string[]) => void;
  setRenderedTranscriptEntryLimit: (limit: number) => void;
  threadBusy: boolean;
  thinkingThreadKeys: Record<string, boolean>;
  agentCommandThreadKeys: Record<string, boolean>;
  agentCommandsStatus?: AgentCommandsStatus;
  setViewport: (viewport?: ThreadViewportState) => void;
  viewport?: ThreadViewportState;
} {
  const {
    desktopApi,
    suspended = false,
    thread,
  } = params;
  const threadKey = thread
    ? threadSummaryIdentityKey(thread)
    : undefined;
  const launchpadMessageCandidate = useMemo(() => {
    if (!threadKey || !thread?.optimisticUserMessage) {
      return undefined;
    }
    return buildLaunchpadMessageCandidate({
      optimisticActiveTurnId: thread.optimisticActiveTurn?.id,
      optimisticUserMessage: thread.optimisticUserMessage,
      threadKey,
    });
  }, [
    thread?.optimisticActiveTurn?.id,
    thread?.optimisticUserMessage,
    threadKey,
  ]);
  const selectedThreadKeyRef = useRef<string | undefined>(undefined);
  const openedTranscriptsRef = useRef(new Set<string>());
  const liveLifecycleVersionsRef = useRef(new Map<string, ThreadLiveLifecycleVersion>());
  const liveContextWindowVersionsRef = useRef(new Map<string, number>());
  const liveAutoCompactionVersionsRef = useRef(new Map<string, number>());
  const liveTurnRecoveryVersionsRef = useRef(new Map<string, number>());
  const liveTranscriptVersionsRef = useRef(new Map<string, number>());
  // The live transcript version at which each item was first observed. Only
  // items not yet covered by an adopted read are kept.
  const liveItemVersionsRef = useRef(new Map<string, Map<string, number>>());
  const consumedOptimisticActiveTurnKeysRef = useRef<Set<string>>(new Set());
  const observedSleepItemKeysRef = useRef<Set<string>>(new Set());
  const launchpadMessageCandidateRef = useRef<{
    candidate: LaunchpadMessageCandidate;
    threadKey: string;
  } | undefined>(undefined);
  const reconciledLaunchpadMessageIdsRef = useRef<Record<string, string>>({});
  const loadedHistoryIndexesRef = useRef<Record<string, TranscriptHistoryIndex>>({});
  const tailUsageDisplayRef = useRef<{
    threadKey: string; revision: string | undefined; entries: AppServerThreadActivityEntry[];
  } | undefined>(undefined);
  // Avoid copying and rescanning every previously retained live aggregate on
  // each ThreadView callback. Map insertion order preserves same-id upserts.
  const retainedLiveEntriesRef = useRef<
    Record<string, Map<string, AppServerThreadEntry>>
  >({});
  // React can replay the hydration effect before its loading state commits.
  // Track the owning read synchronously so automatic hydration cannot send
  // the same initial request twice. Explicit reloads may still supersede it.
  const hydrationsRef = useRef(new Map<string, ThreadHydrationState>());
  const streamRecoveryVersionsRef = useRef(new Map<string, number>());
  const observedLiveTurnIdsRef = useRef(new Map<string, Set<string>>());
  const discontinuousStreamKeysRef = useRef(new Set<string>());
  const remoteDetailInterestRef = useRef<string | undefined>(undefined);
  const continuousRemoteInterestsRef = useRef(new Set<string>());
  const retainedRemoteThreadsRef = useRef(params.retainedRemoteThreads ?? []);
  retainedRemoteThreadsRef.current = params.retainedRemoteThreads ?? [];
  const managesRemoteRetentionRef = useRef(false);
  managesRemoteRetentionRef.current = params.retainedRemoteThreads !== undefined;
  const retainedRemoteKeys = new Set(retainedRemoteThreadsRef.current.map(threadSummaryIdentityKey));
  const retainedRemoteKeysJson = JSON.stringify([...retainedRemoteKeys].sort());
  const previousRetainedRemoteKeysRef = useRef(new Set<string>());
  const staleThinkingLogKeysRef = useRef<Set<string>>(new Set());
  const threadStatusSummarySeedRef = useRef<
    Record<string, { activeTurnId?: string; seed: string; status: "active" | "inactive" }>
  >({});
  // Tool item notifications can outlive turn/completed when a nested command
  // returns a running session. Keep this separate from transcript retention
  // so an observed thread can still show its live work in navigation.
  const liveToolItemsRef = useRef<Record<string, Record<string, string>>>({});
  const [liveToolItemsByThread, setLiveToolItemsByThread] = useState<
    Record<string, Record<string, string>>
  >({});
  // Keep owner baselines separate from optimistic/live state so an unchanged
  // recovery read cannot reuse a locally cleared approval. Share entry objects.
  const conditionalReadsRef = useRef(new Map<string, AppServerReadThreadResponse>());
  // Coalesce high-frequency command output, file-change output, and reasoning
  // delta chunks per thread until the next animation frame or structural boundary.
  const pendingStreamingDeltasRef = useRef(
    new Map<string, PendingThreadStreamingDeltas>()
  );
  const pendingDeltaFlushHandleRef = useRef<
    | { kind: "raf"; id: number }
    | { kind: "timeout"; id: ReturnType<typeof setTimeout> }
    | undefined
  >(undefined);

  const cancelPendingDeltaFlush = useCallback(() => {
    const handle = pendingDeltaFlushHandleRef.current;
    if (!handle) {
      return;
    }
    pendingDeltaFlushHandleRef.current = undefined;
    if (handle.kind === "raf") {
      globalThis.cancelAnimationFrame?.(handle.id);
    } else {
      clearTimeout(handle.id);
    }
  }, []);

  const takeBufferedStreamingDeltas = useCallback(
    (key: string): PendingThreadStreamingDeltas | undefined => {
      const buffered = pendingStreamingDeltasRef.current.get(key);
      if (!buffered) {
        return undefined;
      }
      pendingStreamingDeltasRef.current.delete(key);
      if (pendingStreamingDeltasRef.current.size === 0) {
        cancelPendingDeltaFlush();
      }
      return buffered;
    },
    [cancelPendingDeltaFlush]
  );

  const discardSessionData = useCallback((key: string) => {
    if (key !== selectedThreadKeyRef.current) openedTranscriptsRef.current.delete(key);
    liveLifecycleVersionsRef.current.delete(key);
    liveContextWindowVersionsRef.current.delete(key);
    liveAutoCompactionVersionsRef.current.delete(key);
    liveTurnRecoveryVersionsRef.current.delete(key);
    liveTranscriptVersionsRef.current.delete(key);
    liveItemVersionsRef.current.delete(key);
    conditionalReadsRef.current.delete(key);
    streamRecoveryVersionsRef.current.delete(key);
    observedLiveTurnIdsRef.current.delete(key);
    discontinuousStreamKeysRef.current.delete(key);
    pendingStreamingDeltasRef.current.delete(key);
    if (pendingStreamingDeltasRef.current.size === 0) {
      cancelPendingDeltaFlush();
    }
    delete loadedHistoryIndexesRef.current[key];
    delete retainedLiveEntriesRef.current[key];
    delete reconciledLaunchpadMessageIdsRef.current[key];
  }, [cancelPendingDeltaFlush]);
  const [sessionCache] = useState(() => new ThreadSessionCache<ThreadSessionEntry>(discardSessionData));
  useEffect(() => collectTranscriptMetrics(sessionCache), [sessionCache]);
  const selectedSession = useSyncExternalStore(sessionCache.subscribe, () => sessionCache.get(threadKey));
  const {
    thinkingThreadKeys, approvalRequestThreadKeys: sessionApprovalKeys, inputRequestThreadKeys, staleThinkingRechecks,
  } = useSyncExternalStore(sessionCache.subscribe, sessionCache.getSummary);
  const approvalRequestThreadKeys = useSetupApprovalKeys(sessionApprovalKeys);

  selectedThreadKeyRef.current = threadKey;
  if (launchpadMessageCandidateRef.current?.threadKey !== threadKey) {
    launchpadMessageCandidateRef.current = undefined;
  }
  if (
    threadKey
    && launchpadMessageCandidate
    && reconciledLaunchpadMessageIdsRef.current[threadKey] === undefined
  ) {
    launchpadMessageCandidateRef.current = {
      candidate: launchpadMessageCandidate,
      threadKey,
    };
  }

  useEffect(() => {
    const keys = new Set<string>(JSON.parse(retainedRemoteKeysJson));
    const evicted = [...previousRetainedRemoteKeysRef.current].filter((key) => !keys.has(key));
    previousRetainedRemoteKeysRef.current = keys;
    if (!evicted.length) return;
    for (const key of evicted) {
      // Invalidate late reads as well as completed sessions, even if the
      // background stream marked them interacted while they were retained.
      hydrationsRef.current.set(key, transitionThreadHydration(hydrationsRef.current.get(key), { type: "invalidate" }));
      conditionalReadsRef.current.delete(key);
    }
    sessionCache.remove(evicted, selectedThreadKeyRef.current);
  }, [retainedRemoteKeysJson, sessionCache]);

  const recordRequestResolution = useCallback((key: string, resolution: PendingRequestResolution) => {
    const hydration = hydrationsRef.current.get(key);
    if (hydration?.phase === "loading") (hydration.attempt.resolutions ??= []).push(resolution);
    const cached = conditionalReadsRef.current.get(key);
    if (cached && resolvesHydratedRequest(resolution, cached.pendingRequest)) {
      conditionalReadsRef.current.set(key, { ...cached, pendingRequest: undefined });
    }
  }, []);

  const updateSession = useCallback(
    (
      targetThreadKey: string,
      updater: (current: ThreadSessionEntry) => ThreadSessionEntry,
    ): void => {
      const retained = sessionCache.get(targetThreadKey);
      const previous = retained ?? createEmptyThreadSessionEntry();
      let next = updater(previous);
      if (next === previous) {
        // A no-op notification for an uncached thread may have recorded a live version.
        if (!retained) discardSessionData(targetThreadKey);
        return;
      }
      const nextThinking = hasThinkingState(next);
      if ((sessionCache.getSummary().thinkingThreadKeys[targetThreadKey] === true) !== nextThinking) {
        next = {
          ...next,
          thinkingSinceAt: nextThinking
            ? previous.thinkingSinceAt ?? Date.now()
            : undefined,
        };
      }
      sessionCache.set(targetThreadKey, next, selectedThreadKeyRef.current, nextThinking);
    },
    [discardSessionData, sessionCache],
  );

  const flushAllPendingStreamingDeltas = useCallback(() => {
    if (pendingStreamingDeltasRef.current.size === 0) {
      return;
    }
    const pendingEntries = [...pendingStreamingDeltasRef.current.entries()];
    pendingStreamingDeltasRef.current.clear();
    for (const [pendingThreadKey, buffer] of pendingEntries) {
      updateSession(pendingThreadKey, (current) =>
        applyBufferedStreamingDeltas(current, buffer)
      );
    }
  }, [updateSession]);

  const schedulePendingDeltaFlush = useCallback(() => {
    if (pendingDeltaFlushHandleRef.current !== undefined) {
      return;
    }
    const runFlush = () => {
      pendingDeltaFlushHandleRef.current = undefined;
      flushAllPendingStreamingDeltas();
    };
    if (typeof globalThis.requestAnimationFrame === "function") {
      const id = globalThis.requestAnimationFrame(runFlush);
      pendingDeltaFlushHandleRef.current = { kind: "raf", id };
    } else {
      const id = setTimeout(runFlush, 16);
      pendingDeltaFlushHandleRef.current = { kind: "timeout", id };
    }
  }, [flushAllPendingStreamingDeltas]);

  useEffect(() => {
    const pendingDeltas = pendingStreamingDeltasRef.current;
    return () => {
      cancelPendingDeltaFlush();
      pendingDeltas.clear();
    };
  }, [cancelPendingDeltaFlush]);

  useEffect(() => {
    if (!threadKey) {
      return;
    }
    const buffered = takeBufferedStreamingDeltas(threadKey);
    if (!buffered) {
      return;
    }
    updateSession(threadKey, (current) =>
      applyBufferedStreamingDeltas(current, buffered)
    );
  }, [takeBufferedStreamingDeltas, threadKey, updateSession]);

  const logStaleThinkingState = useCallback(
    (params: {
      current: ThreadSessionEntry;
      reasons: ThinkingStateReason[];
      response: AppServerReadThreadResponse;
      targetThreadKey: string;
    }): void => {
      const logRendererDiagnostic = desktopApi?.logRendererDiagnostic;
      if (!logRendererDiagnostic) {
        return;
      }

      const reasonSignature = params.reasons
        .map((reason) =>
          [
            reason.kind,
            reason.entryType,
            reason.entryId,
            reason.entryStatus,
            reason.turnId,
            reason.turnStatus,
          ].filter(Boolean).join(":")
        )
        .join("|");
      const logKey = `${params.targetThreadKey}:${params.response.fetchedAt}:${reasonSignature}`;
      if (staleThinkingLogKeysRef.current.has(logKey)) {
        return;
      }
      staleThinkingLogKeysRef.current.add(logKey);

      void logRendererDiagnostic({
        details: {
          activeTurnId: params.current.activeTurnId,
          expectOwnUpdate: params.current.expectOwnUpdate,
          lastTouchedAt: params.current.lastTouchedAt,
          optimisticEntries: summarizeOptimisticEntries(
            params.current.optimisticEntries
          ),
          pendingAssistantMessageId: params.current.pendingAssistantMessage?.id,
          pendingMcpInteraction: Boolean(params.current.pendingMcpInteraction),
          pendingRequestId: params.current.pendingRequest?.params.requestId,
          pendingStatusText: params.current.pendingStatusText,
          pendingUserInput: Boolean(params.current.pendingUserInput),
          reasons: params.reasons,
          staleAgeMs: params.current.thinkingSinceAt
            ? Date.now() - params.current.thinkingSinceAt
            : undefined,
          threadKey: params.targetThreadKey,
          threadStatus: readResponseThreadStatus(params.response),
        },
        level: "warn",
        message: readResponseThreadStatus(params.response) === "notLoaded"
          ? "stale thinking state cleared after unloaded thread read"
          : "stale thinking state cleared after idle thread read",
      }).catch(() => undefined);
    },
    [desktopApi?.logRendererDiagnostic]
  );

  const initialHistoryLimit = params.initialHistoryLimit;

  const loadLatest = useCallback(
    async (targetThread: NavigationThreadSummary, details = false, restart = false): Promise<void> => {
      if (suspended) {
        return;
      }
      const readThread = desktopApi?.readThread;
      const targetThreadKey = threadSummaryIdentityKey(targetThread);
      const streamRecoveryVersion = streamRecoveryVersionsRef.current.get(targetThreadKey) ?? 0;
      const hydrationVersion = `${getThreadHydrationVersion(targetThread)}:${streamRecoveryVersion}`;

      if (!readThread) {
        updateSession(targetThreadKey, (current) => ({
          ...current,
          failedRead: { diagnostic: "Desktop bridge is missing readThread().", message: "The desktop bridge is unavailable." },
          failedHydrationVersion: hydrationVersion,
          lastTouchedAt: Date.now(),
          loading: false,
          loadingMore: false,
        }));
        return;
      }

      const hydration = transitionThreadHydration(hydrationsRef.current.get(targetThreadKey), {
        type: "begin",
        lifecycle: liveLifecycleVersionsRef.current.get(targetThreadKey),
      });
      if (hydration.phase !== "loading") return;
      const attempt = hydration.attempt;
      hydrationsRef.current.set(targetThreadKey, hydration);
      const liveTranscriptVersion = liveTranscriptVersionsRef.current.get(targetThreadKey);
      const liveContextWindowVersion = liveContextWindowVersionsRef.current.get(targetThreadKey);
      const liveAutoCompactionVersion = liveAutoCompactionVersionsRef.current.get(targetThreadKey);
      const liveTurnRecoveryVersion = liveTurnRecoveryVersionsRef.current.get(targetThreadKey);

      updateSession(targetThreadKey, (current) => ({
        ...current,
        failedRead: undefined,
        failedHydrationVersion: undefined,
        // Preserve lastTouchedAt while expectOwnUpdate is active so starting a
        // read does not reset the own-update grace window on stale turns or
        // after a backward wall-clock jump.
        ...(current.expectOwnUpdate ? {} : { lastTouchedAt: Date.now() }),
        loading: true,
        // A latest hydration supersedes any older-page read for the same
        // thread. Its request-version bump makes that page response stale, so
        // release the loading state here instead of waiting for a response
        // that will intentionally be discarded (or may never arrive).
        loadingMore: false,
      }));

      const federationTarget = targetThread.federation?.ref.target ?? readRendererFederationTarget();
      const wantDetails = details || Boolean(sessionCache.get(targetThreadKey)?.detailsLoaded);
      try {
        desktopApi?.recordStartupProfileEvent?.("thread-hydration:start", {
          backend: targetThread.source,
          threadId: targetThread.id,
        });
        const previousResponse = wantDetails || restart ? undefined : conditionalReadsRef.current.get(targetThreadKey);
        const hydrationStartedAt = performance.now();
        const fetchedResponse = await readThread({
          display: {
            resource: "transcript",
            deferReasoningBodies: true,
            ...(targetThread.source === "codex" && initialHistoryLimit !== undefined ? { deferCommandOutput: true } : {}),
            ...(!wantDetails && federationTarget?.scope === "remote" ? { deferActivityDetails: true } : {}),
          },
          backend: targetThread.source,
          ...(initialHistoryLimit !== undefined
            ? { limit: initialHistoryLimit }
            : {}),
          federationTarget,
          ...(federationTarget?.scope === "remote"
            ? {
                knownRevision: previousResponse?.replayRevision ?? "",
                ...(previousResponse?.replayPrefixCheckpoints?.length
                  ? { knownPrefixes: previousResponse.replayPrefixCheckpoints }
                  : {}),
                readReason: params.readReason ?? "thread-view",
              }
            : {}),
          threadId: targetThread.id,
        });
        const readRoundTripMs = Math.round(performance.now() - hydrationStartedAt);
        let response = resolveConditionalThreadReadResponse(fetchedResponse, previousResponse);
        desktopApi?.recordStartupProfileEvent?.("thread-hydration:response", {
          backend: targetThread.source,
          entryCount: response.replay.entries.length,
          threadId: targetThread.id,
        });

        if (!isCurrentHydration(hydrationsRef.current.get(targetThreadKey), attempt)) {
          return;
        }
        const requestResolvedDuringRead = attempt.resolutions?.some((resolution) =>
          resolvesHydratedRequest(resolution, response.pendingRequest));
        if (requestResolvedDuringRead) response = { ...response, pendingRequest: undefined };
        if (response.replayRevision) {
          conditionalReadsRef.current.set(targetThreadKey, response);
        } else if (restart) {
          conditionalReadsRef.current.delete(targetThreadKey);
        }
        if (
          !response.replay.pagination.supportsPagination
          || !response.replay.pagination.hasPreviousPage
        ) {
          delete loadedHistoryIndexesRef.current[targetThreadKey];
        }

        const continuousStream = !discontinuousStreamKeysRef.current.has(targetThreadKey);
        let didArchiveWindowPrefix = false;
        let archivedWindowPrefixSource: LoadedTranscriptHistory | undefined;
        let archivedWindowHistory: LoadedTranscriptHistory | undefined;

        updateSession(targetThreadKey, (rawCurrent) => {
          // A read can capture active state before turn/completed and arrive
          // after it. Keep its transcript, but let the newer live lifecycle
          // own activity and pending interactions (also for a racing start).
          // A compatible active status alone has no turn ID or interaction,
          // so the snapshot must still be allowed to supply those fields.
          if (!isCurrentHydration(hydrationsRef.current.get(targetThreadKey), attempt)) return rawCurrent;
          const bufferedDeltas = takeBufferedStreamingDeltas(targetThreadKey);
          const current = foldPendingStreamingToOptimistic(
            bufferedDeltas
              ? applyBufferedStreamingDeltas(rawCurrent, bufferedDeltas)
              : rawCurrent,
          );
          const lifecycleChangedDuringRead = requestResolvedDuringRead || hydrationLifecycleChanged(
            attempt,
            liveLifecycleVersionsRef.current.get(targetThreadKey),
            readResponseThreadStatus(response) === "active",
            current.backendReportedActive,
          );
          const transcriptChangedDuringRead =
            liveTranscriptVersion !== liveTranscriptVersionsRef.current.get(targetThreadKey);
          const retainedLiveEntryStore =
            retainedLiveEntriesRef.current[targetThreadKey];
          const retainedLiveEntries = retainedLiveEntryStore
            ? [...retainedLiveEntryStore.values()]
            : [];
          const liveTranscriptSources = [
            ...current.optimisticEntries,
            ...retainedLiveEntries,
            ...(current.pendingAssistantMessage ? [current.pendingAssistantMessage] : []),
          ];
          const transcriptOrderSources = mergeTranscriptEntries(
            current.response?.replay.entries ?? [],
            liveTranscriptSources
          );
          const orderedResponse = carryForwardTranscriptEntryOrder(
            withLiveSleepOutcomes(response, transcriptOrderSources),
            transcriptOrderSources,
            liveTranscriptSources
          );
          // Keep the cursor bridge for an in-flight older page, and the
          // observed live tail when a lifecycle or item event overtook this
          // read. Dropping a completed message also loses the sequence that
          // its redelivery must reuse, even if the turn itself did not change.
          const bridgesRetainedRows = Boolean(current.loadedHistory) || current.loadingMore
            || lifecycleChangedDuringRead || transcriptChangedDuringRead;
          const pageTurnIds = transcriptTurnIds(response.replay.entries);
          const previousPageTurnIds = current.providerPageTurnIds;
          const recoveringStream = (current.hydratedStreamRecoveryVersion ?? 0) !== streamRecoveryVersion;
          // Once the provider page has retired from the working tail, only
          // its last owner-confirmed turn can still prove this bridge. The
          // observed live tail alone cannot prove continuity.
          const lostRetiredPageBridge = Boolean(current.loadedHistory)
            && !previousPageTurnIds?.size
            && Boolean(loadedHistoryIndexesRef.current[targetThreadKey]?.warmEntryIds.size)
            && (current.providerPageAnchorTurnId === undefined || !pageTurnIds.has(current.providerPageAnchorTurnId));
          // A bridge assumes the page continues the provider rows above it.
          // A page cursor falls between turns, so that holds only when the page
          // shares a turn with them. Otherwise turns can lie between the two
          // that no loaded page or cursor covers, such as a tool-only turn
          // whose live row was pruned once it completed. Live rows matching
          // the page prove nothing: they are not a provider page. Restart the
          // history from this page's own cursor instead.
          // A viewport can start anywhere in one long turn. A turn ID
          // alone cannot connect its predecessor to the new window. Never
          // bridge a gap or reuse a cursor from another projection.
          const windowContinuity = evaluateBoundedWindowContinuity({
            currentResponse: current.response,
            freshResponse: response,
            restart,
            hydratedFromOwner: Boolean(current.hydratedFromOwner),
            continuousStream,
            previousPageTurnIds,
            observedLiveTurnIds: observedLiveTurnIdsRef.current.get(targetThreadKey),
            optimisticEntries: current.optimisticEntries,
            retainedLiveEntries,
            matchesOptimisticUserMessage: (freshEntry, optimisticEntry) =>
              messageMatchesOptimisticEntry(
                {
                  id: freshEntry.id,
                  role: freshEntry.role,
                  text: freshEntry.text,
                  parts: freshEntry.parts,
                  createdAt: freshEntry.createdAt,
                },
                optimisticEntry,
                { allowImageUrlMismatch: true },
              ),
          });
          const { unprovenWindow, provenWindowAdvance, archivedPrefixEntries } = windowContinuity;
          const skipsProviderTurns = restart || (!provenWindowAdvance && bridgesRetainedRows && (unprovenWindow
            || (response.replay.pagination.supportsPagination
            && response.replay.pagination.hasPreviousPage
            && (lostRetiredPageBridge
              || (!current.loadedHistory && !previousPageTurnIds?.size && pageTurnIds.size > 0)
              || (previousPageTurnIds && previousPageTurnIds.size > 0
                && ![...previousPageTurnIds].some((turnId) => pageTurnIds.has(turnId)))))));
          if (skipsProviderTurns) {
            delete loadedHistoryIndexesRef.current[targetThreadKey];
          }
          let nextLoadedHistory = current.loadedHistory;
          let archivedPrefixIds: Set<string> | undefined;
          if (
            !skipsProviderTurns
            && archivedPrefixEntries.length > 0
            && current.response
            && response.replay.pagination.supportsPagination
            && response.replay.pagination.hasPreviousPage
          ) {
            archivedPrefixIds = new Set(archivedPrefixEntries.map((entry) => entry.id));
            const historyIndex =
              loadedHistoryIndexesRef.current[targetThreadKey]
              ?? createTranscriptHistoryIndex();
            loadedHistoryIndexesRef.current[targetThreadKey] = historyIndex;
            if (!didArchiveWindowPrefix || archivedWindowPrefixSource !== current.loadedHistory) {
              didArchiveWindowPrefix = true;
              archivedWindowPrefixSource = current.loadedHistory;
              archivedWindowHistory = appendTranscriptHistoryPage({
                history: current.loadedHistory,
                index: historyIndex,
                page: {
                  ...current.response,
                  replay: {
                    ...current.response.replay,
                    entries: archivedPrefixEntries,
                    messages: transcriptMessagesForEntries(
                      archivedPrefixEntries,
                      current.response.replay.messages,
                    ),
                  },
                },
                tailEntries: response.replay.entries,
              });
            }
            nextLoadedHistory = archivedWindowHistory;
          }
          let retainedResponse = current.response;
          if (archivedPrefixIds && retainedResponse) {
            const entries = retainedResponse.replay.entries.filter(
              (entry) => !archivedPrefixIds!.has(entry.id),
            );
            retainedResponse = {
              ...retainedResponse,
              replay: {
                ...retainedResponse.replay,
                entries,
                messages: transcriptMessagesForEntries(entries, retainedResponse.replay.messages),
              },
            };
          } else if (skipsProviderTurns && retainedResponse) {
            const versions = liveItemVersionsRef.current.get(targetThreadKey);
            const capture = liveTranscriptVersion ?? 0;
            const entries = retainedResponse.replay.entries.filter((entry) => {
              const seenAfterRead =
                (versions?.get(entry.id) ?? 0) > capture
                || (entry.type === "activity"
                  && entry.details.some((detail) => (versions?.get(detail.id) ?? 0) > capture));
              if (seenAfterRead) {
                return true;
              }
              if (unprovenWindow || lostRetiredPageBridge) {
                return false;
              }
              // History restarted from this page's previousCursor, so pre-read
              // rows from skipped older turns (not on this page) belong behind
              // that cursor rather than stranded above this page in `tail`.
              const turnId = transcriptEntryTurnId(entry);
              return turnId !== undefined && pageTurnIds.has(turnId);
            });
            retainedResponse = {
              ...retainedResponse,
              replay: {
                ...retainedResponse.replay,
                entries,
                messages: transcriptMessagesForEntries(entries, retainedResponse.replay.messages),
              },
            };
          }
          const preservesLiveRows = lifecycleChangedDuringRead || transcriptChangedDuringRead;
          const responseWithRetainedTail = preserveRetainedTranscriptTail(
            reconcileCorrespondenceSnapshot(orderedResponse, current.response),
            retainedResponse,
            bridgesRetainedRows && !archivedPrefixIds,
            preservesLiveRows,
          );
          const remainingPreviousTurnIds =
            archivedPrefixIds && previousPageTurnIds
              ? new Set(
                  (retainedResponse?.replay.entries ?? [])
                    .map((entry) => transcriptEntryTurnId(entry))
                    .filter(
                      (turnId): turnId is string =>
                        turnId !== undefined && previousPageTurnIds.has(turnId),
                    ),
                )
              : previousPageTurnIds;
          const providerPageTurnIds =
            bridgesRetainedRows && !skipsProviderTurns && remainingPreviousTurnIds
              ? new Set([...remainingPreviousTurnIds, ...pageTurnIds])
              : pageTurnIds;
          const pendingRequestTurnId = response.pendingRequest
            ? readNotificationTurnId(response.pendingRequest)
            : undefined;
          const endedAcpPermission = response.pendingRequest?.params.acpMethod === "session/request_permission"
            && pendingRequestTurnId
            && consumedOptimisticActiveTurnKeysRef.current.has(`${targetThreadKey}:${pendingRequestTurnId}`);
          const hydratedPendingRequest = lifecycleChangedDuringRead || endedAcpPermission ? undefined : response.pendingRequest;
          const hydratedPendingUserInput =
            hydratedPendingRequest && isRequestUserInputNotification(hydratedPendingRequest)
              ? restoreQuestionnaireState(hydratedPendingRequest, current.pendingUserInput)
              : undefined;
          const hydratedPendingMcpInteraction =
            hydratedPendingRequest && isMcpElicitationNotification(hydratedPendingRequest)
              ? createMcpElicitationState(hydratedPendingRequest, current.pendingMcpInteraction)
              : undefined;
          const workflowApproval = hydratedPendingMcpInteraction?.workflowApproval === true;
          const hydratedApprovalRequest =
            hydratedPendingRequest && isApprovalRequestNotification(hydratedPendingRequest)
              ? hydratedPendingRequest
              : undefined;
          const hydratedPendingInteraction = Boolean(
            hydratedPendingUserInput
            || hydratedPendingMcpInteraction
            || hydratedApprovalRequest
          );
          const shouldClearStaleInteraction =
            !lifecycleChangedDuringRead
            && !hydratedPendingInteraction
            && hasPendingInteraction(current);
          // Host tool calls can remain pending after their provider turn ends.
          // Only a request the renderer can present as an interaction owns a
          // turn here; otherwise it would undo idle reconciliation below.
          const hydratedPendingTurnId = hydratedPendingInteraction && hydratedPendingRequest
            ? readNotificationTurnId(hydratedPendingRequest)
            : undefined;
          const hydratedCompletedTurn = didHydrateCompletedTurn(
            current.response,
            responseWithRetainedTail
          );
          const needsHydrationAfterCompletion =
            current.needsHydrationAfterCompletion && !hydratedCompletedTurn;
          const completionHydrationRetries = needsHydrationAfterCompletion
            ? current.completionHydrationRetries + 1
            : 0;
          const thinkingReasons = describeThinkingState(current);
          const reportedThreadStatus = lifecycleChangedDuringRead
            ? undefined
            : readResponseThreadStatus(response);
          const reportedActiveTurn = reportedThreadStatus === "active"
            ? readTrailingInProgressTurn(responseWithRetainedTail)
            : undefined;
          const reportedEndedAcpTurn = isAcpBackendId(response.backend)
            && reportedActiveTurn
            && consumedOptimisticActiveTurnKeysRef.current.has(`${targetThreadKey}:${reportedActiveTurn.id}`);
          const responseThreadStatus = reportedEndedAcpTurn ? undefined : reportedThreadStatus;
          const {
            ownUpdateSettlesAt,
            ownUpdateStillSettling,
            reviewUpdateStillSettling,
            backendReportedActive,
            shouldClearStaleThinking,
          } = evaluateHydrationThinkingSettlement({
            lifecycleChangedDuringRead,
            recoveringStream,
            isRemoteThread: federationTarget?.scope === "remote",
            responseThreadStatus,
            activeTurnId: current.activeTurnId,
            confirmedActiveTurnId: current.confirmedActiveTurnId,
            backendReportedActive: current.backendReportedActive,
            expectOwnUpdate: current.expectOwnUpdate,
            hasOptimisticActiveTurn: Boolean(targetThread.optimisticActiveTurn),
            lastTouchedAt: current.lastTouchedAt,
            now: Date.now(),
            ownUpdateIdleGraceMs: OWN_UPDATE_IDLE_GRACE_MS,
            hasThinkingReasons: thinkingReasons.length > 0,
            pendingReviewSubmissions: Boolean(current.pendingReviewSubmissions),
            hydratedPendingInteraction,
            workflowApproval,
            responseHasActiveTurnCompleted: responseHasCompletedTurn(
              responseWithRetainedTail,
              current.activeTurnId,
            ),
            responseHasActiveTurnInProgress: responseHasInProgressTurn(
              responseWithRetainedTail,
              current.activeTurnId,
            ),
            retainedResponseHasActiveTurnInProgress: responseHasInProgressTurn(
              current.response ?? response,
              current.activeTurnId,
            ),
            hasTrailingInProgressTurn: Boolean(
              readTrailingInProgressTurn(responseWithRetainedTail),
            ),
            hasInProgressReviewTurn: sessionHasInProgressReviewTurn(
              current,
              current.activeTurnId,
            ),
            rawResponseHasActiveTurnCompleted: response.replay.entries.some(
              (entry) =>
                entry.turn?.id === current.activeTurnId
                && isCompletedTurnMetadata(entry.turn),
            ),
          });

          if (shouldClearStaleThinking) {
            if (targetThread.optimisticActiveTurn) {
              consumedOptimisticActiveTurnKeysRef.current.add(
                `${targetThreadKey}:${targetThread.optimisticActiveTurn.id}`
              );
            }
            logStaleThinkingState({
              current,
              reasons: thinkingReasons,
              response: responseWithRetainedTail,
              targetThreadKey,
            });
          }
          const currentAfterStaleThinking =
            shouldClearStaleThinking
              ? settleTransientMessage(current)
              : current;

          // A window that opens a thread mid-turn (a fresh local window, or a
          // federation remote viewer) never saw turn/started, so the hydrated
          // snapshot is its only signal that a turn is running. Without an
          // active turn id the transcript collapses live commentary into
          // "previous messages" groups while the turn is still writing them.
          const trailingInProgressTurn =
            !shouldClearStaleThinking && responseThreadStatus === "active"
              ? reportedActiveTurn
              : undefined;
          const pageSharesPreviousTurn =
            Boolean(previousPageTurnIds?.size)
            && [...previousPageTurnIds!].some((turnId) => pageTurnIds.has(turnId));
          const droppedSkippedTurns =
            response.replay.pagination.supportsPagination
            && response.replay.pagination.hasPreviousPage
            && !provenWindowAdvance
            && (skipsProviderTurns || (!pageSharesPreviousTurn && pageTurnIds.size > 0));
          // The viewer can miss a turn/completed and the next turn/started
          // (a dropped stream). When this page restarted history behind its
          // cursor, shows none of the viewer's active turn, and the owner
          // reports a different turn in progress, that active turn ended
          // behind the cursor. Keeping it would exempt its rows from pruning
          // and render them below the page's newer turn. A child turn whose
          // root is the active turn (a split review or a steer) continues
          // that turn, and the live turn/started path keeps the root active.
          const activeTurnId = current.activeTurnId;
          const supersedesSkippedActiveTurn =
            droppedSkippedTurns
            && trailingInProgressTurn !== undefined
            && activeTurnId !== undefined
            && activeTurnId !== trailingInProgressTurn.id
            && current.turnRootIds?.get(trailingInProgressTurn.id) !== activeTurnId
            && !responseWithRetainedTail.replay.entries.some((entry) =>
              entry.turn?.id === activeTurnId || entry.turn?.rootTurnId === activeTurnId);
          const shouldAdoptHydratedTurn =
            trailingInProgressTurn !== undefined
            && (supersedesSkippedActiveTurn
              || shouldAdoptStartedTurn(current, trailingInProgressTurn.id));
          const nextActiveTurnState = transitionHydratedActiveTurn(current, {
            clear: shouldClearStaleThinking,
            pendingTurnId: hydratedPendingTurnId,
            adoptTurn: shouldAdoptHydratedTurn ? trailingInProgressTurn : undefined,
            backendReportedActive,
          });
          const survivingActiveTurnId = nextActiveTurnState.activeTurnId;
          const liveItemVersions = liveItemVersionsRef.current.get(targetThreadKey);
          const seenAfterCapture = liveRowsSeenAfterCapture(liveItemVersions, liveTranscriptVersion);
          const pruneSkippedReviews =
            droppedSkippedTurns
            && (recoveringStream
              || Boolean(previousPageTurnIds?.size)
              || Boolean(current.loadedHistory));
          const nextRetainedLiveEntries = pruneOptimisticEntries(
            retainedLiveEntries,
            responseWithRetainedTail,
            undefined,
            undefined,
            {
              seenAfterCapture,
              droppedSkippedTurns,
              pruneSkippedReviews,
              activeTurnId: survivingActiveTurnId,
            },
          );
          const didPruneRetainedLiveEntries =
            nextRetainedLiveEntries.length !== retainedLiveEntries.length;
          if (didPruneRetainedLiveEntries && retainedLiveEntryStore) {
            if (nextRetainedLiveEntries.length === 0) {
              delete retainedLiveEntriesRef.current[targetThreadKey];
            } else {
              retainedLiveEntryStore.clear();
              for (const entry of nextRetainedLiveEntries) {
                retainedLiveEntryStore.set(entry.id, entry);
              }
            }
          }
          // This read becomes the capture. Items it covers can no longer
          // count as seen after it, so only newer ones stay in the map.
          if (liveItemVersions) {
            const capture = liveTranscriptVersion ?? 0;
            for (const [itemId, version] of liveItemVersions) {
              if (version <= capture) liveItemVersions.delete(itemId);
            }
          }

          // Recovery can use a revalidated page: an earlier read may have
          // cached the owner's newer reading while a racing event took
          // precedence on screen. Live readings still win during this read.
          const replayContextWindow = readContextWindowFill(response.replay.contextWindow);
          const mergedReplayContextWindow =
            replayContextWindow && !replayContextWindow.cost && currentAfterStaleThinking.contextWindow?.cost
              ? { ...replayContextWindow, cost: currentAfterStaleThinking.contextWindow.cost }
              : replayContextWindow;
          const snapshotContextWindow =
            liveContextWindowVersion === liveContextWindowVersionsRef.current.get(targetThreadKey)
            && (!currentAfterStaleThinking.contextWindow
              || (response.backend === "claude" && (!fetchedResponse.unchanged || recoveringStream))
              || (recoveringStream
                && mergedReplayContextWindow !== undefined
                && (mergedReplayContextWindow.totalTokens !== currentAfterStaleThinking.contextWindow.totalTokens
                  || mergedReplayContextWindow.modelContextWindow !== currentAfterStaleThinking.contextWindow.modelContextWindow
                  || mergedReplayContextWindow.cost?.amount !== currentAfterStaleThinking.contextWindow.cost?.amount
                  || mergedReplayContextWindow.cost?.currency !== currentAfterStaleThinking.contextWindow.cost?.currency)))
              ? mergedReplayContextWindow
              : undefined;
          // A live phase received during the read is newer. On stream
          // recovery, an older owner that omits this field clears the cache.
          const adoptCompactionSnapshot =
            liveAutoCompactionVersion === liveAutoCompactionVersionsRef.current.get(targetThreadKey)
            && (response.autoCompaction !== undefined || recoveringStream);
          const adoptTurnRecoverySnapshot =
            liveTurnRecoveryVersion === liveTurnRecoveryVersionsRef.current.get(targetThreadKey)
            && (response.turnRecovery !== undefined || recoveringStream);
          return {
            ...currentAfterStaleThinking,
            ...(adoptCompactionSnapshot ? { autoCompaction: response.autoCompaction ?? undefined } : {}),
            ...(adoptTurnRecoverySnapshot
              ? {
                  turnRecovery:
                    response.turnRecovery && response.turnRecovery.phase !== "idle"
                      ? response.turnRecovery
                      : undefined,
                }
              : {}),
            ...(snapshotContextWindow ? { contextWindow: snapshotContextWindow } : {}),
            ...nextActiveTurnState,
            failedRead: undefined,
            expectOwnUpdate: false,
            failedHydrationVersion: undefined,
            hydratedEnvironmentSetupVersion:
              getEnvironmentSetupHydrationVersion(targetThread),
            hydratedInitialHistoryLimit: initialHistoryLimit,
            hydratedFromOwner: true,
            detailsLoaded:
              wantDetails && !response.replay.pagination.window
                ? true
                : current.detailsLoaded,
            hydratedStreamRecoveryVersion: streamRecoveryVersion,
            hydratedUpdatedAt:
              needsHydrationAfterCompletion && completionHydrationRetries < 2
                ? undefined
                : targetThread.updatedAt,
            initialLoadDurationMs:
              current.initialLoadDurationMs ?? response.readDurationMs,
            lastTouchedAt: Date.now(),
            loadedHistory:
              response.replay.pagination.supportsPagination
              && response.replay.pagination.hasPreviousPage
              && !skipsProviderTurns
                ? nextLoadedHistory
                : undefined,
            ...(skipsProviderTurns
              ? {
                  loadedHistoryResets: (current.loadedHistoryResets ?? 0) + 1,
                  loadingMore: false,
                }
              : {}),
            providerPageTurnIds,
            providerPageAnchorTurnId: [...pageTurnIds].at(-1),
            loading: false,
            completionHydrationRetries,
            needsHydrationAfterCompletion,
            retainedLiveEntryCount: nextRetainedLiveEntries.length,
            retainedLiveEntryVersion:
              current.retainedLiveEntryVersion
              + (didPruneRetainedLiveEntries ? 1 : 0),
            optimisticEntries: pruneOptimisticEntries(
              current.optimisticEntries,
              responseWithRetainedTail,
              reconciledLaunchpadMessageIdsRef.current[targetThreadKey],
              launchpadMessageCandidateRef.current?.threadKey === targetThreadKey
                ? launchpadMessageCandidateRef.current.candidate
                : undefined,
              {
                retainInProgressReviews: true,
                seenAfterCapture,
                droppedSkippedTurns,
                pruneSkippedReviews,
                activeTurnId: survivingActiveTurnId,
              },
            ),
            liveCaptureVersion: liveTranscriptVersion ?? 0,
            pendingAssistantMessage: shouldClearStaleThinking
              ? undefined
              : current.pendingAssistantMessage,
            browserCompletionDrafts: shouldClearStaleThinking
              ? undefined
              : current.browserCompletionDrafts,
            ...transitionHydratedInteractions(current, {
              // A missed provider completion clears the turn, not a live owner gate.
              clearThinking: shouldClearStaleThinking && !workflowApproval,
              clearInteraction: shouldClearStaleInteraction,
              backendReportedActive,
              hydrated: hydratedPendingInteraction ? {
                pendingMcpInteraction: hydratedPendingMcpInteraction,
                pendingRequest: hydratedApprovalRequest,
                pendingUserInput: hydratedPendingUserInput,
                pendingStatusText: hydratedPendingUserInput ? "Waiting for input"
                  : hydratedPendingMcpInteraction ? "Waiting for MCP approval" : "Waiting for approval",
              } : undefined,
            }),
            response: responseWithRetainedTail,
            staleThinkingRecheckAt:
              lifecycleChangedDuringRead
              ? current.staleThinkingRecheckAt
              : federationTarget?.scope !== "remote" && (ownUpdateStillSettling || reviewUpdateStillSettling)
              ? ownUpdateSettlesAt
              : undefined,
            transientMessage: shouldClearStaleThinking
              ? undefined
              : current.transientMessage,
          };
        });
        discontinuousStreamKeysRef.current.delete(targetThreadKey);
        if (restart) {
          observedLiveTurnIdsRef.current.delete(targetThreadKey);
        }
        reportSlowThreadHydration({
          logRendererDiagnostic: desktopApi?.logRendererDiagnostic,
          backend: targetThread.source,
          threadId: targetThread.id,
          startedAt: hydrationStartedAt,
          readRoundTripMs,
          mainReadMs: fetchedResponse.readDurationMs,
          entries: response.replay.entries.length,
        });
      } catch (error) {
        desktopApi?.recordStartupProfileEvent?.("thread-hydration:error", {
          backend: targetThread.source,
          error: error instanceof Error ? error.message : String(error),
          threadId: targetThread.id,
        });
        if (!isCurrentHydration(hydrationsRef.current.get(targetThreadKey), attempt)) {
          return;
        }

        updateSession(targetThreadKey, (current) => isCurrentHydration(hydrationsRef.current.get(targetThreadKey), attempt) ? ({
          ...current,
          failedRead: failedTranscriptRead(error, restart ? "restart" : details ? "details" : "latest", federationTarget?.scope === "remote"),
          failedHydrationVersion: hydrationVersion,
          lastTouchedAt: Date.now(),
          loading: false,
        }) : current);
      } finally {
        hydrationsRef.current.set(targetThreadKey, transitionThreadHydration(hydrationsRef.current.get(targetThreadKey), { type: "settle", attempt }));
      }
    },
    [
      desktopApi?.logRendererDiagnostic,
      desktopApi?.readThread,
      desktopApi?.recordStartupProfileEvent,
      initialHistoryLimit,
      params.readReason,
      logStaleThinkingState,
      sessionCache,
      suspended,
      takeBufferedStreamingDeltas,
      updateSession,
    ]
  );

  const reload = useCallback(async (): Promise<void> => {
    if (thread) {
      await loadLatest(thread);
    }
  }, [loadLatest, thread]);

  const loadDetails = useCallback(async (): Promise<void> => {
    if (thread) await loadLatest(thread, true);
  }, [loadLatest, thread]);

  const prefetchInFlightRef = useRef<string | undefined>(undefined);
  const prefetch = useCallback((target: NavigationThreadSummary): void => {
    if (suspended) return;
    // Cold ACP reads can spawn a live agent process, boot its MCP servers,
    // and emit interactive prompts (such as folder trust), so speculative
    // read-ahead never reads ACP threads before the operator selects them.
    if (isAcpBackendId(target.source)) return;
    // One read-ahead at a time. Once the operator opens the thread being read
    // ahead, that read is the open thread's own, so others may start.
    const inFlight = prefetchInFlightRef.current;
    if (inFlight !== undefined && inFlight !== selectedThreadKeyRef.current) return;
    const targetKey = threadSummaryIdentityKey(target);
    // Anything already cached or loading, and the open thread, has its own
    // reads; a read-ahead only ever starts a thread's first one. A session a
    // live event created for a thread never read holds no transcript yet. A
    // failed read waits for the operator to reopen the thread.
    const cached = sessionCache.get(targetKey);
    if (targetKey === selectedThreadKeyRef.current || cached?.response || cached?.loading
      || cached?.failedHydrationVersion !== undefined) return;
    if (hydrationsRef.current.get(targetKey)?.phase === "loading") return;
    const peerStatus = target.federation?.peerStatus;
    if (peerStatus !== undefined && peerStatus !== "connected") return;
    // The transcript is held from here on, so live items must land in it the
    // way they do for an opened one; dropping them would leave a running
    // thread's read-ahead stale when it is opened mid-turn.
    openedTranscriptsRef.current.add(targetKey);
    updateSession(targetKey, (current) => ({ ...current, prefetched: true, lastTouchedAt: Date.now() }));
    // Losing a tie for the read-ahead slots evicts it at once. Its read would
    // then recreate it without the read-ahead mark, among the opened threads.
    if (!sessionCache.get(targetKey)) return;
    prefetchInFlightRef.current = targetKey;
    void loadLatest(target).finally(() => {
      if (prefetchInFlightRef.current === targetKey) prefetchInFlightRef.current = undefined;
    });
  }, [loadLatest, sessionCache, suspended, updateSession]);

  useEffect(() => {
    if (!threadKey) {
      return;
    }

    openedTranscriptsRef.current.add(threadKey);
    updateSession(threadKey, (current) => ({
      ...current,
      // A failed hydration is suppressed while the operator remains on the
      // same thread/version so a dead backend cannot create a retry loop.
      // Selecting the thread again is an explicit retry after conditions may
      // have changed, such as a Federation peer reconnecting.
      failedHydrationVersion: undefined,
      lastTouchedAt: Date.now(),
      // Opened now: it joins the viewed threads' pool.
      prefetched: undefined,
    }));
  }, [threadKey, updateSession]);

  useEffect(() => {
    const remoteDetailInterest = !suspended
      && (thread?.federation?.ref.target ?? readRendererFederationTarget())?.scope === "remote"
      ? threadKey : undefined;
    if (remoteDetailInterestRef.current !== remoteDetailInterest) {
      remoteDetailInterestRef.current = remoteDetailInterest;
      if (remoteDetailInterest
        && !continuousRemoteInterestsRef.current.has(remoteDetailInterest)
        && (selectedSession || hydrationsRef.current.get(remoteDetailInterest)?.phase === "loading")) {
        // Another window can preserve the process-wide subscription while
        // this window misses events. Renewed local interest must catch up
        // independently of owner acknowledgements or navigation timestamps.
        // Initial interest already gets an initial read. Giving it a recovery
        // version before its session exists lets Strict Mode's mount replay
        // prune that version and incorrectly invalidate the in-flight read.
        streamRecoveryVersionsRef.current.set(remoteDetailInterest,
          (streamRecoveryVersionsRef.current.get(remoteDetailInterest) ?? 0) + 1);
        discontinuousStreamKeysRef.current.add(remoteDetailInterest);
        observedLiveTurnIdsRef.current.delete(remoteDetailInterest);
      }
    }
    // Read suspension also covers the health probe on every owner switch. It
    // does not stop our retained subscriptions or the global event listener.
    // Real disconnects/gaps invalidate these baselines through stream recovery.
    continuousRemoteInterestsRef.current = new Set(JSON.parse(retainedRemoteKeysJson));
    if (!thread || !threadKey) {
      return;
    }

    if (thread.threadStatus === "active" || isInactiveThreadStatus(thread.threadStatus)) {
      const summarySeed = `${thread.threadStatus}:${thread.updatedAt ?? "unknown"}`;
      const previousSummary = threadStatusSummarySeedRef.current[threadKey];
      if (previousSummary?.seed !== summarySeed) {
        const backendReportedActive = thread.threadStatus === "active";
        const currentActiveTurnId = sessionCache.get(threadKey)?.activeTurnId;
        threadStatusSummarySeedRef.current[threadKey] = {
          seed: summarySeed,
          status: backendReportedActive ? "active" : "inactive",
          ...(currentActiveTurnId ? { activeTurnId: currentActiveTurnId } : {}),
        };
        updateSession(threadKey, (current) => {
          // Navigation is a bootstrap/recovery projection, not a new turn.
          // Metadata can advance updatedAt while its active flag still lags
          // either a terminal event or a live turn start already received by
          // this session. Only an active -> idle navigation transition recorded
          // for the same active turn may override a live-active session.
          const navObservedCurrentTurnActive =
            previousSummary?.status === "active"
            && previousSummary.activeTurnId === current.activeTurnId;
          if (
            liveLifecycleVersionsRef.current.has(threadKey)
            && (
              backendReportedActive
              || (current.backendReportedActive && !navObservedCurrentTurnActive)
            )
          ) {
            return current;
          }
          const shouldRecheckStaleThinking =
            !backendReportedActive
            && !current.pendingReviewSubmissions
            && hasThinkingState({ ...current, backendReportedActive: false });
          if (
            current.backendReportedActive === backendReportedActive
            && !shouldRecheckStaleThinking
          ) {
            return current;
          }

          const now = Date.now();
          return {
            ...current,
            backendReportedActive,
            lastTouchedAt: now,
            // Remote recovery is driven by subscription epochs and sequence
            // gaps. An idle projection can lag an admitted turn or precede its
            // terminal event; it must not schedule a full transcript read.
            staleThinkingRecheckAt: thread.federation?.capabilities?.includes("event_subscriptions")
              || backendReportedActive
              ? undefined
              : shouldRecheckStaleThinking
                ? now + OWN_UPDATE_IDLE_GRACE_MS
                : current.staleThinkingRecheckAt,
          };
        });
      }
    }

    if (
      launchpadMessageCandidate
      && reconciledLaunchpadMessageIdsRef.current[threadKey] === undefined
    ) {
      const optimisticEntry = launchpadMessageCandidate.entry;
      updateSession(threadKey, (current) => {
        const persistedMessage = current.response?.replay.entries.find(
          (entry): entry is AppServerThreadMessageEntry =>
            entry.type === "message"
            && matchesAuthoritativeLaunchpadMessage(
              entry,
              launchpadMessageCandidate,
            )
        );
        const persistedMessageExists = persistedMessage !== undefined;
        if (persistedMessage) {
          reconciledLaunchpadMessageIdsRef.current[threadKey] =
            persistedMessage.id;
        }
        const persistedTextMessageExists = current.response?.replay.messages.some(
          (message) => messageEchoesOptimisticEntry(message, optimisticEntry)
        );
        const optimisticMessageExists = optimisticMessageEntries(
          current.optimisticEntries
        ).some((entry) =>
          messageMatchesOptimisticEntry(
            {
              id: entry.id,
              role: entry.role,
              text: entry.text,
              parts: entry.parts,
              createdAt: entry.createdAt,
            },
            optimisticEntry,
            { allowImageUrlMismatch: true }
          )
        );

        if (persistedMessageExists || optimisticMessageExists || persistedTextMessageExists) {
          const response = mergeImagePartsIntoResponse(current.response, [optimisticEntry]);
          return response && response !== current.response
            ? {
                ...current,
                lastTouchedAt: Date.now(),
                response,
              }
            : current;
        }

        return {
          ...current,
          expectOwnUpdate: true,
          interacted: true,
          lastTouchedAt: Date.now(),
          optimisticEntries: [
            ...current.optimisticEntries,
            optimisticEntry,
          ],
        };
      });
    }

    const optimisticActiveTurn = thread.optimisticActiveTurn;
    if (optimisticActiveTurn) {
      updateSession(threadKey, (current) => {
        const optimisticActiveTurnKey = `${threadKey}:${optimisticActiveTurn.id}`;
        if (consumedOptimisticActiveTurnKeysRef.current.has(optimisticActiveTurnKey)) {
          return current;
        }

        const activeTurnStartedAt =
          optimisticActiveTurn.startedAt ?? current.activeTurnStartedAt ?? Date.now();
        const optimisticReviewEntry: AppServerThreadReviewEntry | undefined =
          optimisticActiveTurn.reviewDisplayText
            ? {
                type: "review",
                id: `optimistic-launchpad-review-${threadKey}`,
                review: optimisticActiveTurn.reviewDisplayText,
                displayText: optimisticActiveTurn.reviewDisplayText,
                createdAt: activeTurnStartedAt,
                turn: {
                  id: optimisticActiveTurn.id,
                  status: "in_progress",
                  startedAt: activeTurnStartedAt,
                },
              }
            : undefined;
        const responseReviewExists =
          optimisticReviewEntry &&
          current.response?.replay.entries.some(
            (entry) =>
              entry.type === "review" &&
              reviewEntriesMatch(entry, optimisticReviewEntry)
          );
        const optimisticReviewExists =
          optimisticReviewEntry &&
          current.optimisticEntries.some(
            (entry) =>
              entry.type === "review" &&
              reviewEntriesMatch(entry, optimisticReviewEntry)
          );
        const nextOptimisticEntries =
          optimisticReviewEntry &&
          !responseReviewExists &&
          !optimisticReviewExists
            ? [...current.optimisticEntries, optimisticReviewEntry]
            : current.optimisticEntries;
        const nextPendingStatusText =
          current.pendingStatusText ?? optimisticActiveTurn.statusText;

        if (
          current.activeTurnId === optimisticActiveTurn.id &&
          current.pendingStatusText === nextPendingStatusText &&
          nextOptimisticEntries === current.optimisticEntries
        ) {
          return current;
        }

        return {
          ...current,
          activeTurnId: optimisticActiveTurn.id,
          activeTurnStartedAt,
          expectOwnUpdate: true,
          interacted: true,
          lastTouchedAt: Date.now(),
          optimisticEntries: nextOptimisticEntries,
          pendingStatusText: nextPendingStatusText,
        };
      });
    }

    const session = selectedSession;
    const streamRecoveryVersion = streamRecoveryVersionsRef.current.get(threadKey) ?? 0;
    const hydrationVersion = `${getThreadHydrationVersion(thread)}:${streamRecoveryVersion}`;
    if (hydrationsRef.current.get(threadKey)?.phase === "loading") {
      return;
    }
    // Every automatic refresh shares the failure guard, including completion,
    // metadata and history-size reconciliation of an already loaded transcript.
    // A rejected read cannot satisfy those conditions; retrying on each state
    // update would repeatedly clear the error and toggle loading until recovery.
    // Explicit reload/reselection and a new hydration version can still retry.
    if (session?.failedHydrationVersion === hydrationVersion) {
      return;
    }
    if (!session?.response) {
      if (!session?.loading) {
        void loadLatest(thread);
      }
      return;
    }

    if (session.loading) {
      return;
    }

    // A live event for a thread with no transcript in this window starts one
    // from that event alone. That is not the thread's history, and the
    // active-turn check below would hold it back until the turn ends, leaving
    // only the current turn on screen with nothing older to scroll to.
    if (!session.hydratedFromOwner) {
      void loadLatest(thread);
      return;
    }

    if (
      session.hydratedEnvironmentSetupVersion
      !== getEnvironmentSetupHydrationVersion(thread)
    ) {
      void loadLatest(thread);
      return;
    }

    if ((session.hydratedStreamRecoveryVersion ?? 0) !== streamRecoveryVersion) {
      void loadLatest(thread);
      return;
    }

    // Live events own active-turn updates, including for mounted remote
    // threads. Renewed local interest or an acknowledged subscription/gap
    // requests catch-up; ordinary navigation timestamps do not imply missing
    // transcript data.
    if ((session.activeTurnId && ((thread.federation?.ref.target ?? readRendererFederationTarget())?.scope !== "remote" || thread.federation?.capabilities?.includes("event_subscriptions")))
      || (session.backendReportedActive
        && thread.federation?.capabilities?.includes("event_subscriptions"))) return;

    if (
      session.needsHydrationAfterCompletion &&
      session.completionHydrationRetries < 2
    ) {
      void loadLatest(thread);
      return;
    }

    // Mounted remote transcripts already receive idle metadata and terminal
    // items through their subscription. Only explicit recovery above or a
    // requested history-size change needs another snapshot.
    if (thread.federation?.capabilities?.includes("event_subscriptions")
      && !session.needsHydrationAfterCompletion) {
      if (session.hydratedInitialHistoryLimit !== initialHistoryLimit) {
        void loadLatest(thread);
      }
      return;
    }

    if (thread.updatedAt == null || session.hydratedUpdatedAt === thread.updatedAt) {
      if (session.hydratedInitialHistoryLimit !== initialHistoryLimit) {
        void loadLatest(thread);
      }
      return;
    }

    if (session.needsHydrationAfterCompletion) {
      void loadLatest(thread);
      return;
    }

    if (session.expectOwnUpdate) {
      if (!hasThinkingState(session) || !hasHydratedTranscriptContent(session)) {
        void loadLatest(thread);
        return;
      }

      updateSession(threadKey, (current) => ({
        ...current,
        expectOwnUpdate: false,
        hydratedUpdatedAt: thread.updatedAt,
        lastTouchedAt: Date.now(),
      }));
      return;
    }

    if (session.interacted) {
      if (!hasHydratedTranscriptContent(session)) {
        void loadLatest(thread);
        return;
      }

      void loadLatest(thread);
      return;
    }

    void loadLatest(thread);
  }, [
    initialHistoryLimit,
    launchpadMessageCandidate,
    loadLatest,
    retainedRemoteKeysJson,
    selectedSession,
    suspended,
    thread,
    threadKey,
    updateSession,
  ]);

  useEffect(() => {
    if (!thread || !threadKey) {
      return;
    }
    if (thread.federation?.capabilities?.includes("event_subscriptions")) return;
    const recheckAt = selectedSession?.staleThinkingRecheckAt;
    if (typeof recheckAt !== "number") {
      return;
    }
    const timer = setTimeout(() => {
      updateSession(threadKey, (current) => ({
        ...current,
        hydratedUpdatedAt: undefined,
        lastTouchedAt: Date.now(),
        staleThinkingRecheckAt: undefined,
      }));
      void loadLatest(thread);
    }, Math.max(0, recheckAt - Date.now()) + 1);
    return () => {
      clearTimeout(timer);
    };
  }, [loadLatest, selectedSession?.staleThinkingRecheckAt, thread, threadKey, updateSession]);

  useEffect(() => {
    const timers = Object.entries(staleThinkingRechecks).flatMap(
      ([sessionThreadKey, recheckAt]) => {
        if (sessionThreadKey === threadKey) {
          return [];
        }

        return [
          setTimeout(() => {
            updateSession(sessionThreadKey, (current) => {
              if (backgroundThinkingRecheckAt(current) !== recheckAt) {
                return current;
              }
              takeBufferedStreamingDeltas(sessionThreadKey);

              // Unfocused threads do not have a NavigationThreadSummary to
              // feed through loadLatest(). Once the backend has remained idle
              // for the completion grace, clear only renderer-owned live
              // state. Durable transcript entries hydrate when the thread is
              // next selected.
              const settled = settleTransientMessage(current);
              return {
                ...settled,
                activeTurnId: undefined,
                activeTurnStartedAt: undefined,
                backendReportedActive: false,
                confirmedActiveTurnId: undefined,
                completionHydrationRetries: 0,
                expectOwnUpdate: false,
                hydratedUpdatedAt: undefined,
                needsHydrationAfterCompletion: true,
                optimisticEntries: settled.optimisticEntries.filter(
                  (entry) => !isLiveOptimisticEntry(entry)
                ),
                pendingAssistantMessage: undefined,
                pendingCommandOutputs: undefined,
                pendingFileChangeEntries: undefined,
                pendingReasoningEntries: undefined,
                browserCompletionDrafts: undefined,
                pendingStatusText: undefined,
                safetyBuffering: undefined,
                staleThinkingRecheckAt: undefined,
              };
            });
          }, Math.max(0, recheckAt - Date.now()) + 1),
        ];
      }
    );

    return () => {
      for (const timer of timers) {
        clearTimeout(timer);
      }
    };
  }, [staleThinkingRechecks, takeBufferedStreamingDeltas, threadKey, updateSession]);

  useEffect(() => {
    if (!desktopApi?.onAgentEvent) {
      return;
    }

    return desktopApi.onAgentEvent((event) => {
      if (event.notification.method === "federation/eventStream/changed"
        || (event.notification.method === "federation/peerStatus/changed"
          && event.notification.params.status === "connected")) {
        const scopedThreadKey =
          event.notification.method === "federation/eventStream/changed"
          && typeof event.notification.params.threadId === "string"
            ? agentEventThreadIdentityKey(event, event.notification.params.threadId)
            : undefined;
        const targets = new Map(retainedRemoteThreadsRef.current.map((item) => [threadSummaryIdentityKey(item), item.federation?.ref.target]));
        if (threadKey) targets.set(threadKey, thread?.federation?.ref.target ?? readRendererFederationTarget());
        for (const [key, target] of targets) {
          if (target?.scope !== "remote" || target.instanceId !== event.notification.params.instanceId) continue;
          if (scopedThreadKey && key !== scopedThreadKey) continue;
          // Mark inactive cached sessions too; recover them lazily on selection.
          streamRecoveryVersionsRef.current.set(key, (streamRecoveryVersionsRef.current.get(key) ?? 0) + 1);
          if (!scopedThreadKey) {
            discontinuousStreamKeysRef.current.add(key);
            observedLiveTurnIdsRef.current.delete(key);
          }
          updateSession(key, (current) => ({ ...current, lastTouchedAt: Date.now() }));
        }
        return;
      }
      const notificationThreadId =
        "threadId" in event.notification.params &&
        typeof event.notification.params.threadId === "string"
          ? event.notification.params.threadId
          : undefined;

      if (!notificationThreadId) {
        return;
      }

      const targetThreadKey = agentEventThreadIdentityKey(event, notificationThreadId);
      const isUnfocusedThread = targetThreadKey !== selectedThreadKeyRef.current;
      const isRetainedRemoteThread = retainedRemoteThreadsRef.current.some((item) => threadSummaryIdentityKey(item) === targetThreadKey);
      let sleepItemAlreadyObserved = false;
      if (event.backend === "codex") {
        const method = event.notification.method;
        if (method === "item/started" || method === "item/completed") {
          const item = getNotificationItem(event.notification.params);
          const detail = item ? buildLiveToolDetails(item, undefined, method)[0] : undefined;
          if (detail?.sleep) {
            sleepItemAlreadyObserved = observeCodexSleepItem(
              observedSleepItemKeysRef.current,
              targetThreadKey,
              readNotificationTurnId(event.notification),
              detail.id,
            );
          }
          if (detail) {
            const currentItems = liveToolItemsRef.current[targetThreadKey] ?? {};
            if (method === "item/started" && (
              item?.status === "inProgress" || item?.status === "in_progress"
            )) {
              const turnId = readNotificationTurnId(event.notification);
              if (turnId && currentItems[detail.id] !== turnId) {
                const next = {
                  ...liveToolItemsRef.current,
                  [targetThreadKey]: { ...currentItems, [detail.id]: turnId },
                };
                liveToolItemsRef.current = next;
                setLiveToolItemsByThread(next);
              }
            } else if (method === "item/completed" && currentItems[detail.id]) {
              const nextItems = { ...currentItems };
              delete nextItems[detail.id];
              const next = { ...liveToolItemsRef.current };
              if (Object.keys(nextItems).length > 0) {
                next[targetThreadKey] = nextItems;
              } else {
                delete next[targetThreadKey];
              }
              liveToolItemsRef.current = next;
              setLiveToolItemsByThread(next);
            }
          }
        } else if (method === "turn/failed" || method === "turn/cancelled") {
          const turnId = readNotificationTurnId(event.notification);
          const currentItems = liveToolItemsRef.current[targetThreadKey];
          if (turnId && currentItems) {
            const nextItems = Object.fromEntries(
              Object.entries(currentItems).filter(([, itemTurnId]) => itemTurnId !== turnId),
            );
            if (Object.keys(nextItems).length !== Object.keys(currentItems).length) {
              const next = { ...liveToolItemsRef.current };
              if (Object.keys(nextItems).length > 0) {
                next[targetThreadKey] = nextItems;
              } else {
                delete next[targetThreadKey];
              }
              liveToolItemsRef.current = next;
              setLiveToolItemsByThread(next);
            }
          }
        } else if (
          method === "thread/status/changed"
          && typeof event.notification.params.status === "object"
          && event.notification.params.status !== null
          && "type" in event.notification.params.status
          && event.notification.params.status.type === "notLoaded"
          && liveToolItemsRef.current[targetThreadKey]
        ) {
          const next = { ...liveToolItemsRef.current };
          delete next[targetThreadKey];
          liveToolItemsRef.current = next;
          setLiveToolItemsByThread(next);
        }
      }
      if (
        event.notification.method === "turn/completed"
        || event.notification.method === "turn/failed"
        || event.notification.method === "turn/cancelled"
      ) {
        const terminalTurnId = readNotificationTurnId(event.notification);
        if (terminalTurnId) {
          consumedOptimisticActiveTurnKeysRef.current.add(`${targetThreadKey}:${terminalTurnId}`);
        }
        if (event.relatedReviewTurnId) {
          consumedOptimisticActiveTurnKeysRef.current.add(`${targetThreadKey}:${event.relatedReviewTurnId}`);
        }
        void desktopApi.logRendererDiagnostic?.({
          level: "info",
          message: "renderer received terminal turn notification",
          details: {
            method: event.notification.method,
            threadKey: targetThreadKey,
            turnId: readNotificationTurnId(event.notification),
            focused: !isUnfocusedThread,
          },
        }).catch(() => undefined);
      }
      // Another window can still subscribe to an evicted thread. Its events
      // must not recreate this window's discarded transcript cache.
      if (managesRemoteRetentionRef.current && event.federationTarget?.scope === "remote"
        && isUnfocusedThread && !isRetainedRemoteThread) return;
      if (event.notification.method === "thread/autoCompaction/updated") {
        const autoCompaction = event.notification.params as ThreadAutoCompactionStatus;
        const previous = liveAutoCompactionVersionsRef.current.get(targetThreadKey) ?? 0;
        liveAutoCompactionVersionsRef.current.set(targetThreadKey, previous + 1);
        updateSession(targetThreadKey, (current) => ({ ...current, autoCompaction, lastTouchedAt: Date.now() }));
        return;
      }
      if (event.notification.method === "thread/turnRecovery/updated") {
        const turnRecovery = event.notification.params as AppServerThreadTurnRecoveryStatus;
        const nextRecovery = turnRecovery.phase === "idle" ? undefined : turnRecovery;
        const previous = liveTurnRecoveryVersionsRef.current.get(targetThreadKey) ?? 0;
        liveTurnRecoveryVersionsRef.current.set(targetThreadKey, previous + 1);
        updateSession(targetThreadKey, (current) => {
          if (current.turnRecovery === undefined && nextRecovery === undefined) {
            return current;
          }
          return {
            ...current,
            turnRecovery: nextRecovery,
            lastTouchedAt: Date.now(),
          };
        });
        return;
      }
      // A local thread can run without any window opening it. Keep its
      // lifecycle live, and let the first owner read supply its history.
      const retainTranscript = !isUnfocusedThread || isRetainedRemoteThread
        || (event.federationTarget ?? readRendererFederationTarget())?.scope === "remote"
        || openedTranscriptsRef.current.has(targetThreadKey);
      const isTranscriptUpdate = isThreadLocalTranscriptNotification(event.notification);
      const liveContextWindow = event.notification.method === "thread/contextWindow/updated"
        && event.notification.params.source !== "compaction"
        ? readContextWindowFill(event.notification.params)
        : undefined;
      const liveTokenUsageContextWindow = event.notification.method === "thread/tokenUsage/updated"
        ? normalizeThreadContextWindowState(event.notification.params.tokenUsage)
        : undefined;
      const liveContextWindowInvalidated =
        event.notification.method === "thread/compacted"
        || event.notification.method === "thread/rewound";
      if (retainTranscript && (liveContextWindow || liveTokenUsageContextWindow || liveContextWindowInvalidated)) {
        const previous = liveContextWindowVersionsRef.current.get(targetThreadKey) ?? 0;
        liveContextWindowVersionsRef.current.set(targetThreadKey, previous + 1);
      }

      let eventLiveTranscriptVersion: number | undefined;
      const recordLiveItemVersion = (id: string) => {
        if (!retainTranscript || eventLiveTranscriptVersion === undefined) {
          return;
        }
        let itemVersions = liveItemVersionsRef.current.get(targetThreadKey);
        if (!itemVersions) {
          itemVersions = new Map();
          liveItemVersionsRef.current.set(targetThreadKey, itemVersions);
        }
        if (!itemVersions.has(id)) {
          itemVersions.set(id, eventLiveTranscriptVersion);
        }
      };

      // Allocate the live version at delivery so reads and terminal promotions
      // agree on which events the captured owner response can cover.
      if (retainTranscript && (isTranscriptUpdate || event.notification.method === "turn/started" || event.notification.method === "turn/completed" || event.notification.method === "turn/failed" || event.notification.method === "turn/cancelled")) {
        recordObservedLiveTurn(
          observedLiveTurnIdsRef.current,
          targetThreadKey,
          readNotificationTurnId(event.notification),
        );
      }
      if (retainTranscript && (isTranscriptUpdate || event.notification.method === "turn/completed")) {
        eventLiveTranscriptVersion =
          (liveTranscriptVersionsRef.current.get(targetThreadKey) ?? 0) + 1;
        liveTranscriptVersionsRef.current.set(
          targetThreadKey,
          eventLiveTranscriptVersion,
        );
        if (isTranscriptUpdate) {
          const itemId = liveNotificationItemId(event.notification);
          if (itemId) {
            recordLiveItemVersion(itemId);
          }
        }
      }

      if (event.notification.method === "serverRequest/resolved" && typeof event.notification.params.requestId === "string") {
        recordRequestResolution(targetThreadKey, { requestId: event.notification.params.requestId });
      } else if (event.notification.method === "mcpServer/elicitation/complete" && typeof event.notification.params.elicitationId === "string") {
        recordRequestResolution(targetThreadKey, {
          elicitationId: event.notification.params.elicitationId,
          ...(typeof event.notification.params.serverName === "string" ? { serverName: event.notification.params.serverName } : {}),
          ...(typeof event.notification.params.requestId === "string" ? { requestId: event.notification.params.requestId } : {}),
        });
      } else if (event.notification.method === "thread/status/changed"
        || event.notification.method === "turn/started"
        || event.notification.method === "turn/completed"
        || event.notification.method === "turn/failed"
        || event.notification.method === "turn/cancelled"
        || isApprovalRequestNotification(event.notification)
        || isRequestUserInputNotification(event.notification)
        || isMcpElicitationNotification(event.notification)) {
        const previous = liveLifecycleVersionsRef.current.get(targetThreadKey);
        liveLifecycleVersionsRef.current.set(targetThreadKey, {
          revision: (previous?.revision ?? 0) + 1,
          turnRevision: (previous?.turnRevision ?? 0)
            + (event.notification.method === "thread/status/changed" ? 0 : 1),
        });
      }

      // Compaction limits what the next request sends to the model; it does
      // not change what happened in the thread. Every backend's read still
      // returns the earlier turns, with the same item ids and order, plus a
      // "Compacted context" row (apps/desktop/docs/protocol-captures.md#compaction-and-history).
      // Earlier rows, cursors and the running turn all stay valid, so only a
      // rewind resets the transcript.
      const resetsTranscript = event.notification.method === "thread/rewound";
      if (retainTranscript && resetsTranscript) {
        // Reads and pagination cursors from before the reset cannot rebuild
        // the new history. Invalidate them before scheduling a fresh read.
        hydrationsRef.current.set(targetThreadKey, transitionThreadHydration(
          hydrationsRef.current.get(targetThreadKey), { type: "invalidate" },
        ));
        conditionalReadsRef.current.delete(targetThreadKey);
      }

      const getOrCreatePendingDeltaBuffer = (now: number): PendingThreadStreamingDeltas => {
        let buffer = pendingStreamingDeltasRef.current.get(targetThreadKey);
        if (!buffer) {
          buffer = { lastTouchedAt: now };
          pendingStreamingDeltasRef.current.set(targetThreadKey, buffer);
        }
        return buffer;
      };
      const retainedForDelta = sessionCache.get(targetThreadKey);
      const canBufferDelta = !retainedForDelta?.transientMessage && !event.relatedReviewTurnId;
      if (canBufferDelta && event.notification.method === "item/commandExecution/outputDelta") {
        if (!retainTranscript) {
          return;
        }
        const notifParams = event.notification.params as Record<string, unknown>;
        const delta = typeof notifParams.delta === "string" ? notifParams.delta : "";
        const itemId =
          typeof notifParams.itemId === "string"
            ? notifParams.itemId
            : typeof notifParams.item_id === "string"
              ? notifParams.item_id
              : undefined;
        if (!delta || !itemId) {
          return;
        }
        const now = Date.now();
        appendBufferedCommandOutput(getOrCreatePendingDeltaBuffer(now), itemId, delta, now);
        schedulePendingDeltaFlush();
        return;
      }

      if (
        canBufferDelta
        && !isApprovalRequestNotification(event.notification)
        && (
          event.notification.method === "item/reasoning/summaryPartAdded"
          || event.notification.method === "item/reasoning/summaryTextDelta"
          || event.notification.method === "item/reasoning/textDelta"
        )
      ) {
        if (!retainTranscript) {
          return;
        }
        const itemId = event.notification.params.itemId?.trim();
        if (!itemId) {
          return;
        }
        const now = Date.now();
        const turn = buildTurnMetadata({
          fallbackId:
            typeof event.notification.params.turnId === "string"
              ? event.notification.params.turnId
              : retainedForDelta?.activeTurnId,
          fallbackStartedAt: retainedForDelta?.activeTurnStartedAt,
          fallbackStatus: "in_progress",
        });
        appendBufferedReasoningDelta(
          getOrCreatePendingDeltaBuffer(now),
          itemId,
          event.notification,
          turn,
          now
        );
        schedulePendingDeltaFlush();
        return;
      }

      if (canBufferDelta && event.notification.method === "item/fileChange/outputDelta") {
        if (!retainTranscript) {
          return;
        }
        const notifParams = event.notification.params as Record<string, unknown>;
        const delta = typeof notifParams.delta === "string" ? notifParams.delta : "";
        if (!delta) {
          return;
        }
        const itemId =
          typeof notifParams.itemId === "string"
            ? notifParams.itemId
            : typeof notifParams.item_id === "string"
              ? notifParams.item_id
              : undefined;
        const turn = buildTurnMetadata({
          fallbackId:
            typeof notifParams.turnId === "string"
              ? notifParams.turnId
              : retainedForDelta?.activeTurnId,
          fallbackStartedAt: retainedForDelta?.activeTurnStartedAt,
          fallbackStatus: "in_progress",
        });
        const entryId = `live-file-change-${
          itemId ?? turn?.id ?? notificationThreadId
        }`;
        const alreadyBuffered = Boolean(
          pendingStreamingDeltasRef.current.get(targetThreadKey)?.fileChangeOutputs?.has(entryId)
        );
        if (alreadyBuffered) {
          const now = Date.now();
          appendBufferedFileChangeDelta(
            getOrCreatePendingDeltaBuffer(now),
            entryId,
            delta,
            turn,
            now
          );
          schedulePendingDeltaFlush();
          return;
        }
        let existingEntry: AppServerThreadActivityEntry | undefined;
        if (retainedForDelta) {
          for (
            let index = retainedForDelta.optimisticEntries.length - 1;
            index >= 0;
            index -= 1
          ) {
            const candidate = retainedForDelta.optimisticEntries[index];
            if (candidate?.type === "activity" && candidate.id === entryId) {
              existingEntry = candidate;
              break;
            }
          }
        }
        if (existingEntry?.details.some((detail) => detail.fileDiff !== undefined)) {
          return;
        }
        if (existingEntry) {
          const now = Date.now();
          appendBufferedFileChangeDelta(
            getOrCreatePendingDeltaBuffer(now),
            entryId,
            delta,
            turn,
            now
          );
          schedulePendingDeltaFlush();
          return;
        }
        if (parseFileChangeOutput(delta, entryId).length === 0) {
          return;
        }
      }

      const isPassiveMetadataNotification =
        event.notification.method === "thread/tokenUsage/updated"
        || event.notification.method === "thread/contextWindow/updated"
        || event.notification.method === "thread/pricing/updated"
        || event.notification.method === "turn/safetyBuffering/updated";
      const bufferedDeltas = isPassiveMetadataNotification
        ? undefined
        : takeBufferedStreamingDeltas(targetThreadKey);
      const shouldFoldStreamingOverlays =
        !isPassiveMetadataNotification
        && event.notification.method !== "item/agentMessage/delta";

      let retainedPrefix: ReturnType<typeof retainSettledTranscriptPrefix>;
      let retainedPrefixSource: ThreadSessionEntry | undefined;
      updateSession(targetThreadKey, (rawSession) => {
        const withBuffered = bufferedDeltas
          ? applyBufferedStreamingDeltas(rawSession, bufferedDeltas)
          : rawSession;
        const session = shouldFoldStreamingOverlays
          ? foldPendingStreamingToOptimistic(withBuffered)
          : withBuffered;
        const transitioned = transitionSafetyBuffering(
          transitionTransientMessagesAtBoundary(session, event.notification),
          event.notification,
        );
        // End the related turn's live placeholders while preserving the
        // output already captured in its activity rows.
        const current = event.relatedReviewTurnId
          ? {
              ...transitioned,
              optimisticEntries: transitioned.optimisticEntries.flatMap((entry) => {
                const turn = entry.turn;
                if (!turn || turn.id !== event.relatedReviewTurnId) return [entry];
                if (
                  (entry.type === "activity" || entry.type === "reasoning")
                  && entry.status === "in_progress"
                ) {
                  return [settleTurnActivity(entry, { ...turn, status: "interrupted" })];
                }
                return isLiveOptimisticEntry(entry) ? [] : [entry];
              }),
            }
          : transitioned;
        if (event.notification.method === "turn/safetyBuffering/updated") {
          return current;
        }
        const nextLastTouchedAt = Date.now();

        if (isApprovalRequestNotification(event.notification)) {
          const notificationTurnId = readNotificationTurnId(event.notification);
          if (event.notification.params.acpMethod === "session/request_permission"
            && notificationTurnId
            && consumedOptimisticActiveTurnKeysRef.current.has(`${targetThreadKey}:${notificationTurnId}`)) {
            return current;
          }
          return {
            ...current,
            activeTurnId: notificationTurnId ?? current.activeTurnId,
            confirmedActiveTurnId: notificationTurnId ?? current.confirmedActiveTurnId,
            interacted: retainTranscript || current.interacted,
            lastTouchedAt: nextLastTouchedAt,
            pendingRequest: event.notification,
            pendingStatusText: "Waiting for approval",
          };
        }

        if (isRequestUserInputNotification(event.notification)) {
          const pendingUserInput = restoreQuestionnaireState(event.notification, current.pendingUserInput);
          if (!pendingUserInput) {
            return current;
          }
          const notificationTurnId = readNotificationTurnId(event.notification);

          return {
            ...current,
            activeTurnId: notificationTurnId ?? current.activeTurnId,
            confirmedActiveTurnId: notificationTurnId ?? current.confirmedActiveTurnId,
            interacted: retainTranscript || current.interacted,
            lastTouchedAt: nextLastTouchedAt,
            pendingStatusText: "Waiting for input",
            pendingUserInput,
          };
        }

        if (isMcpElicitationNotification(event.notification)) {
          const pendingMcpInteraction = createMcpElicitationState(event.notification, current.pendingMcpInteraction);
          if (!pendingMcpInteraction) {
            return current;
          }
          const notificationTurnId = readNotificationTurnId(event.notification);

          return {
            ...current,
            activeTurnId: notificationTurnId ?? current.activeTurnId,
            confirmedActiveTurnId: notificationTurnId ?? current.confirmedActiveTurnId,
            interacted: retainTranscript || current.interacted,
            lastTouchedAt: nextLastTouchedAt,
            pendingMcpInteraction,
            pendingStatusText: "Waiting for MCP approval",
          };
        }

        if (
          event.notification.method === "item/started" &&
          isContextCompactionItemNotification(event.notification)
        ) {
          return {
            ...current,
            expectOwnUpdate: true,
            interacted: retainTranscript || current.interacted,
            lastTouchedAt: nextLastTouchedAt,
            pendingStatusText: "Compacting context",
          };
        }

        // Usage still needs accounting, including task monitor usage on item completion.
        if (!retainTranscript && isTranscriptUpdate
          && event.notification.method !== "item/completed"
          && event.notification.method !== "thread/contextWindow/updated"
          && event.notification.method !== "thread/tokenUsage/updated") {
          return current;
        }

        // Queue admission can publish the authoritative user item before the
        // Composer's startTurn promise adds its optimistic row. Materialize
        // the started item; a later completion reconciles by the same id.
        if (retainTranscript && (
          event.notification.method === "item/started"
          || event.notification.method === "item/completed"
        )) {
          if (event.notification.params.item?.type === "hookPrompt") {
            const hookItem = getNotificationItem(event.notification.params)!;
            const hook = buildCodexHookPromptEntry(hookItem, buildTurnMetadata({
              fallbackId: event.notification.params.turnId ?? current.activeTurnId,
              fallbackStatus: "in_progress",
            }));
            if (!hook) return current;
            const flushed = flushPendingAssistantToOptimistic(current);
            const existing = flushed.optimisticEntries.find((entry) => entry.id === hook.id)
              ?? (flushed.response && getReplayActivityIndex(flushed.response.replay.entries).activityById.get(hook.id));
            const sequence = readRendererSequence(existing) ?? flushed.nextLiveEntrySequence;
            return {
              ...flushed,
              interacted: true,
              expectOwnUpdate: true,
              lastTouchedAt: nextLastTouchedAt,
              nextLiveEntrySequence: Math.max(flushed.nextLiveEntrySequence, sequence + 1),
              optimisticEntries: mergeItems(flushed.optimisticEntries, [withRendererSequence({
                ...hook,
                createdAt: hook.startedAtMs ?? existing?.createdAt ?? hook.completedAtMs ?? nextLastTouchedAt,
              }, sequence)]),
            };
          }
          const userMessageEntry = userMessageEntryFromItem(
            event.notification.params,
            current.response?.replay.entries ?? [],
            current.turnRootIds,
          );
          if (userMessageEntry) {
            const launchpadMessageCandidate =
              launchpadMessageCandidateRef.current?.threadKey === targetThreadKey
                ? launchpadMessageCandidateRef.current.candidate
                : undefined;
            const unreconciledLaunchpadMessageCandidate =
              reconciledLaunchpadMessageIdsRef.current[targetThreadKey]
                === undefined
                ? launchpadMessageCandidate
                : undefined;
            const reconcilesLaunchpadMessage = Boolean(
              unreconciledLaunchpadMessageCandidate
              && matchesAuthoritativeLaunchpadMessage(
                userMessageEntry,
                unreconciledLaunchpadMessageCandidate,
              )
            );
            const steeredTurnId =
              isSteeredMessage(userMessageEntry) ? userMessageEntry.turn?.id : undefined;
            const latestTurnSequence = steeredTurnId
              ? [
                  ...(current.response?.replay.entries ?? []),
                  ...current.optimisticEntries,
                  ...(current.pendingAssistantMessage ? [current.pendingAssistantMessage] : []),
                ].reduce<number | undefined>((greatest, entry) => {
                  if (entry.turn?.id !== steeredTurnId) {
                    return greatest;
                  }
                  const seq = readRendererSequence(entry);
                  return typeof seq === "number"
                    ? Math.max(greatest ?? seq, seq)
                    : greatest;
                }, undefined)
              : undefined;
            const turnStartedExclusiveSequence =
              steeredTurnId && current.activeTurnStartedSequence?.turnId === steeredTurnId
                ? current.activeTurnStartedSequence.sequence - 1
                : undefined;
            const steeredSequenceFloor =
              latestTurnSequence !== undefined && turnStartedExclusiveSequence !== undefined
                ? Math.max(latestTurnSequence, turnStartedExclusiveSequence)
                : latestTurnSequence ?? turnStartedExclusiveSequence;
            const echoEligibleOptimisticEntries =
              steeredSequenceFloor === undefined
                ? current.optimisticEntries
                : current.optimisticEntries.filter((entry) => {
                    const seq = readRendererSequence(entry);
                    return seq === undefined || seq > steeredSequenceFloor;
                  });
            const mergedUserMessageEntry =
              mergeCompletedUserMessageWithPromotedOptimisticEntry(
                mergeCompletedUserMessageWithOptimisticEntry(
                  userMessageEntry,
                  reconcilesLaunchpadMessage
                    && unreconciledLaunchpadMessageCandidate
                    ? [unreconciledLaunchpadMessageCandidate.entry]
                    : echoEligibleOptimisticEntries
                ),
                current.response
              );
            const existingUserEntry = current.response?.replay.entries.find(
              (entry) => entry.id === mergedUserMessageEntry.id
            );
            const hasExistingSameTurnEntries = Boolean(
              mergedUserMessageEntry.turn?.id
              && (
                current.response?.replay.entries.some(
                  (entry) => entry.turn?.id === mergedUserMessageEntry.turn?.id,
                )
                || current.optimisticEntries.some(
                  (entry) => entry.turn?.id === mergedUserMessageEntry.turn?.id,
                )
                || current.pendingAssistantMessage?.turn?.id === mergedUserMessageEntry.turn?.id
              )
            );
            // Only a turn's first user message opens it. Once the turn shows
            // an acknowledged user message that could have opened it, this
            // one was sent mid-turn, whether or not it carries the steered
            // marker: Codex and Claude publish a steer as a plain user item.
            // A pending copy is not evidence, since it may be this very
            // prompt's own echo, and neither is a marked steer: a snapshot can
            // hold one before the opening prompt's echo arrives.
            const followsSameTurnUserMessage = Boolean(
              mergedUserMessageEntry.turn?.id
              && current.response?.replay.entries.some(
                (entry) => entry.type === "message"
                  && entry.role === "user"
                  && entry.id !== mergedUserMessageEntry.id
                  && !isPendingEntryId(entry.id)
                  && !isSteeredMessage(entry)
                  && entry.turn?.id === mergedUserMessageEntry.turn?.id,
              )
            );
            // A late-arriving opening prompt may reach the window after the
            // agent's first reply. Only allocate a new live sequence for
            // mid-turn messages or turns with no prior live entries so a late
            // opening prompt can still place itself above that reply by its
            // earlier send timestamp.
            const shouldAllocateUserSequence =
              isSteeredMessage(mergedUserMessageEntry)
              || followsSameTurnUserMessage
              || !hasExistingSameTurnEntries;
            const userSequence =
              readRendererSequence(mergedUserMessageEntry)
              ?? readRendererSequence(existingUserEntry)
              ?? (shouldAllocateUserSequence ? current.nextLiveEntrySequence : undefined);
            const authoritativeUserMessageEntry =
              userSequence === undefined || readRendererSequence(mergedUserMessageEntry) === userSequence
                ? mergedUserMessageEntry
                : withRendererSequence(mergedUserMessageEntry, userSequence);
            if (reconcilesLaunchpadMessage) {
              reconciledLaunchpadMessageIdsRef.current[targetThreadKey] =
                authoritativeUserMessageEntry.id;
            }
            const flushedForUserMessage =
              current.pendingAssistantMessage && isSteeredMessage(authoritativeUserMessageEntry)
                ? appendPendingAssistantMessage(
                    current.response,
                    {
                      backend: event.backend,
                      threadId: notificationThreadId,
                    },
                    [],
                    current.pendingAssistantMessage
                  )
                : current.response;
            const nextResponse = appendMessageEntries(
              removePromotedOptimisticUserMessage(
                flushedForUserMessage,
                authoritativeUserMessageEntry
              ),
              {
                backend: event.backend,
                threadId: notificationThreadId,
              },
              [authoritativeUserMessageEntry]
            );

            return recordSessionTurnRootId(
              {
                ...current,
                expectOwnUpdate: true,
                interacted: true,
                lastTouchedAt: nextLastTouchedAt,
                nextLiveEntrySequence:
                  userSequence !== undefined
                    ? Math.max(current.nextLiveEntrySequence, userSequence + 1)
                    : current.nextLiveEntrySequence,
                pendingAssistantMessage:
                  isSteeredMessage(authoritativeUserMessageEntry)
                    ? undefined
                    : current.pendingAssistantMessage,
                optimisticEntries:
                  reconcilesLaunchpadMessage
                    && unreconciledLaunchpadMessageCandidate
                    ? current.optimisticEntries.filter(
                        (entry) =>
                          entry.id !== unreconciledLaunchpadMessageCandidate.entry.id
                      )
                    : current.optimisticEntries.filter(
                        (entry) =>
                          entry.id === unreconciledLaunchpadMessageCandidate?.entry.id
                          || entry.type !== "message"
                          || (steeredSequenceFloor !== undefined
                            && (readRendererSequence(entry) ?? Infinity) <= steeredSequenceFloor)
                          || !messageEchoesOptimisticEntry(
                            authoritativeUserMessageEntry,
                            entry,
                          )
                      ),
                response: nextResponse,
              },
              authoritativeUserMessageEntry.turn?.id,
              typeof authoritativeUserMessageEntry.turn?.rootTurnId === "string"
                ? authoritativeUserMessageEntry.turn.rootTurnId
                : undefined,
            );
          }
        }

        if (event.notification.method === "item/started") {
          const item = getNotificationItem(event.notification.params);
          const startedItemTurnId =
            typeof event.notification.params.turnId === "string"
              ? event.notification.params.turnId
              : undefined;
          const isConsumedItemTurn = Boolean(
            startedItemTurnId
            && consumedOptimisticActiveTurnKeysRef.current.has(`${targetThreadKey}:${startedItemTurnId}`),
          );
          const sessionForStartedItem =
            !isConsumedItemTurn && current.staleThinkingRecheckAt !== undefined
              ? {
                  ...current,
                  backendReportedActive: true,
                  lastTouchedAt: nextLastTouchedAt,
                  staleThinkingRecheckAt: undefined,
                }
              : current;
          const activeItemSession =
            !isConsumedItemTurn
            && !sessionForStartedItem.backendReportedActive
            && Boolean(sessionForStartedItem.activeTurnId)
              ? {
                  ...sessionForStartedItem,
                  backendReportedActive: true,
                  lastTouchedAt: nextLastTouchedAt,
                }
              : sessionForStartedItem;
          if (item && item.type === "reasoning" && typeof item.id === "string" && item.id.trim()) {
            const turn = buildTurnMetadata({
              fallbackId:
                typeof event.notification.params.turnId === "string"
                  ? event.notification.params.turnId
                  : current.activeTurnId,
              fallbackStartedAt: current.activeTurnStartedAt,
              fallbackStatus: "in_progress",
            });
            return upsertLiveReasoningEntry(activeItemSession, {
              itemId: item.id.trim(),
              item,
              now: nextLastTouchedAt,
              status: "in_progress",
              turn,
            });
          }
          const startedDetails = item ? normalizeCommandDetailIds(
            event.backend, buildLiveToolDetails(item, undefined, event.notification.method),
          ) : [];
          if (startedDetails.length === 0) {
            return sessionForStartedItem;
          }
          // A Codex sleep cannot outlive its turn. After the turn ended, a
          // repeated start adds nothing to the row the turn's end settled, and
          // one first seen then settles the same way. Other items, such as
          // background commands, keep their own lifecycle.
          const details = isConsumedItemTurn
            ? startedDetails.flatMap((detail) => {
              if (!detail.sleep) return [detail];
              if (sleepItemAlreadyObserved) return [];
              return [detail.status === "in_progress" ? cancelUnfinishedActivityDetail(detail) : detail];
            })
            : startedDetails;
          if (details.length === 0) {
            return sessionForStartedItem;
          }

          const turn = buildTurnMetadata({
            fallbackId:
              typeof event.notification.params.turnId === "string"
                ? event.notification.params.turnId
                : current.activeTurnId,
            fallbackStartedAt: current.activeTurnStartedAt,
            fallbackStatus: "in_progress",
          });
          return upsertLiveActivityEntry(activeItemSession, {
            details,
            codexItemId: event.backend === "codex" && typeof item?.id === "string" ? item.id : undefined,
            now: nextLastTouchedAt,
            threadId: notificationThreadId,
            turn,
          });
        }

        if (event.notification.method === "item/transientMessage/updated") {
          if (
            current.activeTurnId &&
            event.notification.params.turnId &&
            current.activeTurnId !== event.notification.params.turnId
          ) {
            return current;
          }
          const text = event.notification.params.text.trim();
          if (!text) {
            return current.transientMessage
              ? {
                  ...current,
                  lastTouchedAt: nextLastTouchedAt,
                  transientMessage: undefined,
                }
              : current;
          }
          const isSameTransientMessage =
            current.transientMessage?.id === event.notification.params.itemId;
          const turn = buildTurnMetadata({
            fallbackId:
              event.notification.params.turnId ?? current.activeTurnId,
            fallbackStartedAt: current.activeTurnStartedAt,
            fallbackStatus: "in_progress",
          });
          const sequence = isSameTransientMessage
            ? readRendererSequence(current.transientMessage)
            : current.nextLiveEntrySequence;
          const transientMessage: AppServerTransientThreadMessageEntry =
            withRendererSequence(
              {
                type: "transientMessage",
                id: event.notification.params.itemId,
                role: event.notification.params.role,
                phase: event.notification.params.phase,
                createdAt: isSameTransientMessage
                  ? current.transientMessage?.createdAt
                  : nextLastTouchedAt,
                ...(turn ? { turn } : {}),
                text,
              },
              sequence ?? current.nextLiveEntrySequence
            );
          return {
            ...current,
            activeTurnId:
              event.notification.params.turnId ?? current.activeTurnId,
            confirmedActiveTurnId:
              event.notification.params.turnId ?? current.confirmedActiveTurnId,
            expectOwnUpdate: true,
            interacted: true,
            lastTouchedAt: nextLastTouchedAt,
            nextLiveEntrySequence: isSameTransientMessage
              ? current.nextLiveEntrySequence
              : current.nextLiveEntrySequence + 1,
            transientMessage,
          };
        }

        if (
          event.notification.method === "item/agentMessage/delta" &&
          typeof event.notification.params.itemId === "string" &&
          typeof event.notification.params.delta === "string"
        ) {
          const { itemId, delta } = event.notification.params;
          const isSamePendingMessage = current.pendingAssistantMessage?.id === itemId;
          const browserDraft = current.browserCompletionDrafts?.get(itemId);
          let resumedOptimisticIndex = -1;
          if (!isSamePendingMessage && !browserDraft && !current.pendingAssistantMessage) {
            for (let index = current.optimisticEntries.length - 1; index >= 0; index -= 1) {
              const entry = current.optimisticEntries[index];
              if (entry?.type === "message" && entry.role === "assistant" && entry.id === itemId) {
                resumedOptimisticIndex = index;
                break;
              }
            }
          }
          const resumedOptimisticMessage =
            resumedOptimisticIndex !== -1
              ? (current.optimisticEntries[resumedOptimisticIndex] as AppServerThreadMessageEntry)
              : undefined;
          let resumedResponseMessage: AppServerThreadMessageEntry | undefined;
          const responseEntries = current.response?.replay.entries;
          const needsResumedResponse =
            !isSamePendingMessage
            || (!event.notification.params.phase && !current.pendingAssistantMessage?.phase);
          if (
            needsResumedResponse
            && responseEntries
            && getReplayActivityIndex(responseEntries).entryIds.has(itemId)
          ) {
            const deltaTurnId = event.notification.params.turnId;
            for (let index = responseEntries.length - 1; index >= 0; index -= 1) {
              const entry = responseEntries[index];
              if (
                entry?.type === "message"
                && entry.role === "assistant"
                && entry.id === itemId
                && (!deltaTurnId || !entry.turn?.id || entry.turn.id === deltaTurnId)
              ) {
                resumedResponseMessage = entry;
                break;
              }
            }
          }
          const previousMessage = isSamePendingMessage
            ? current.pendingAssistantMessage
            : browserDraft ?? resumedOptimisticMessage ?? resumedResponseMessage;
          const nextOptimisticEntries =
            resumedOptimisticIndex !== -1
              ? current.optimisticEntries.filter((_, index) => index !== resumedOptimisticIndex)
              : current.optimisticEntries;
          const turn = buildTurnMetadata({
            fallbackId: event.notification.params.turnId ?? previousMessage?.turn?.id ?? current.activeTurnId,
            fallbackStartedAt: current.activeTurnStartedAt,
            fallbackStatus: "in_progress",
          });
          const phase =
            event.notification.params.phase
            ?? previousMessage?.phase
            ?? resumedResponseMessage?.phase;
          const shouldFlushPendingAssistant =
            !isSamePendingMessage && Boolean(current.pendingAssistantMessage);
          const promotedOptimisticMessages = shouldFlushPendingAssistant
            ? optimisticMessageEntries(current.optimisticEntries)
            : [];
          for (const entry of promotedOptimisticMessages) {
            recordLiveItemVersion(entry.id);
          }
          const flushedResponse = shouldFlushPendingAssistant
            ? appendPendingAssistantMessage(
                current.response,
                {
                  backend: event.backend,
                  threadId: notificationThreadId,
                },
                promotedOptimisticMessages,
                current.pendingAssistantMessage
              )
            : current.response;
          const carriedSequence = readRendererSequence(previousMessage);
          const allocatedSequence =
            carriedSequence ?? current.nextLiveEntrySequence;
          const nextEntrySequence =
            carriedSequence !== undefined
              ? current.nextLiveEntrySequence
              : current.nextLiveEntrySequence + 1;

          const nextMessage = appendAssistantText(withRendererSequence<Omit<AppServerThreadMessageEntry, "text">>({
            type: "message",
            id: itemId,
            role: "assistant",
            phase,
            ...(event.notification.params.startedAtMs !== undefined ? { startedAtMs: event.notification.params.startedAtMs } : {}),
            createdAt: event.notification.params.startedAtMs ?? previousMessage?.createdAt ?? Date.now(),
            ...(turn ? { turn } : {}),
          }, allocatedSequence), previousMessage, delta);
          const bufferBrowserCompletion = isPendingCodexBrowserCompletion(nextMessage, event.backend);
          const browserCompletionDrafts = bufferBrowserCompletion
            ? new Map(current.browserCompletionDrafts).set(itemId, nextMessage)
            : browserDraft
              ? discardBrowserCompletionDrafts(current.browserCompletionDrafts, (entry) => entry.id === itemId)
              : current.browserCompletionDrafts;

          return {
            ...current,
            expectOwnUpdate: true,
            interacted: true,
            lastTouchedAt: nextLastTouchedAt,
            nextLiveEntrySequence: nextEntrySequence,
            optimisticEntries: nextOptimisticEntries,
            pendingAssistantMessage: bufferBrowserCompletion ? undefined : nextMessage,
            browserCompletionDrafts,
            response: flushedResponse,
          };
        }

        if (event.notification.method === "item/mcpToolCall/progress") {
          const detail = buildMcpProgressDetail(event.notification.params);
          if (!detail) {
            return current;
          }

          const turn = buildTurnMetadata({
            fallbackId:
              typeof event.notification.params.turnId === "string"
                ? event.notification.params.turnId
                : current.activeTurnId,
            fallbackStartedAt: current.activeTurnStartedAt,
            fallbackStatus: "in_progress",
          });
          return upsertLiveActivityEntry(current, {
            details: [detail],
            now: nextLastTouchedAt,
            threadId: notificationThreadId,
            turn,
          });
        }

        if (event.notification.method === "item/commandExecution/outputDelta") {
          const notifParams = event.notification.params as Record<string, unknown>;
          const delta =
            typeof notifParams.delta === "string"
              ? notifParams.delta
              : "";
          const itemId =
            typeof notifParams.itemId === "string"
              ? notifParams.itemId
              : typeof notifParams.item_id === "string"
                ? notifParams.item_id
                : undefined;
          if (!delta || !itemId) {
            return current;
          }

          return appendLiveCommandOutputDelta(current, {
            delta,
            itemId,
            now: nextLastTouchedAt,
          });
        }

        if (
          event.notification.method === "item/reasoning/summaryPartAdded"
          || event.notification.method === "item/reasoning/summaryTextDelta"
          || event.notification.method === "item/reasoning/textDelta"
        ) {
          if (!retainTranscript) {
            return current;
          }
          const itemId = event.notification.params.itemId?.trim();
          if (!itemId) {
            return current;
          }
          const turn = buildTurnMetadata({
            fallbackId:
              typeof event.notification.params.turnId === "string"
                ? event.notification.params.turnId
                : current.activeTurnId,
            fallbackStartedAt: current.activeTurnStartedAt,
            fallbackStatus: "in_progress",
          });
          return upsertLiveReasoningEntry(current, {
            itemId,
            delta: event.notification,
            now: nextLastTouchedAt,
            turn,
          });
        }

        if (event.notification.method === "item/fileChange/patchUpdated") {
          if (!retainTranscript) {
            return current;
          }
          const notifParams = event.notification.params;
          const changes = Array.isArray(notifParams.changes) ? notifParams.changes : [];
          if (changes.length === 0) {
            return current;
          }
          const itemId =
            typeof notifParams.itemId === "string" && notifParams.itemId.trim()
              ? notifParams.itemId.trim()
              : undefined;
          const turn = buildTurnMetadata({
            fallbackId:
              typeof notifParams.turnId === "string"
                ? notifParams.turnId
                : current.activeTurnId,
            fallbackStartedAt: current.activeTurnStartedAt,
            fallbackStatus: "in_progress",
          });
          const entryId = `live-file-change-${
            itemId ?? turn?.id ?? notificationThreadId
          }`;
          return upsertLiveFileChangePatchEntry(current, {
            changes,
            entryId,
            now: nextLastTouchedAt,
            turn,
          });
        }

        if (event.notification.method === "item/fileChange/outputDelta") {
          const notifParams = event.notification.params as Record<string, unknown>;
          const delta = typeof notifParams.delta === "string" ? notifParams.delta : "";
          if (!delta) {
            return current;
          }
          const itemId =
            typeof notifParams.itemId === "string"
              ? notifParams.itemId
              : typeof notifParams.item_id === "string"
                ? notifParams.item_id
                : undefined;
          const turn = buildTurnMetadata({
            fallbackId:
              typeof notifParams.turnId === "string"
                ? notifParams.turnId
                : current.activeTurnId,
            fallbackStartedAt: current.activeTurnStartedAt,
            fallbackStatus: "in_progress",
          });
          const entryId = `live-file-change-${
            itemId ?? turn?.id ?? notificationThreadId
          }`;
          return upsertLiveFileChangeEntry(current, {
            delta,
            entryId,
            now: nextLastTouchedAt,
            turn,
          });
        }

        if (event.notification.method === "turn/started") {
          const startedTurnRecord =
            typeof event.notification.params.turn === "object" &&
            event.notification.params.turn !== null
              ? (event.notification.params.turn as {
                  id?: unknown;
                  rootTurnId?: unknown;
                  status?: unknown;
                  startedAt?: unknown;
                  completedAt?: unknown;
                  durationMs?: unknown;
                })
              : undefined;
          const turnId =
            typeof startedTurnRecord?.id === "string"
              ? startedTurnRecord.id
              : event.notification.params.turnId;
          const startedRootTurnId =
            typeof startedTurnRecord?.rootTurnId === "string"
              ? startedTurnRecord.rootTurnId
              : undefined;
          const withRootTurn = recordSessionTurnRootId(current, turnId, startedRootTurnId);
          if (consumedOptimisticActiveTurnKeysRef.current.has(`${targetThreadKey}:${turnId}`)) {
            return withRootTurn;
          }
          const startedAt =
            normalizeNotificationTimestamp(startedTurnRecord?.startedAt) ?? Date.now();

          const transientTurnYieldedToStartedTurn = Boolean(
            session.transientMessage?.turn?.id
            && session.transientMessage.turn.id === session.activeTurnId
            && turnId !== session.activeTurnId
          );
          if (
            !shouldAdoptStartedTurn(withRootTurn, turnId) &&
            !transientTurnYieldedToStartedTurn
          ) {
            return withRootTurn.staleThinkingRecheckAt !== undefined || !withRootTurn.backendReportedActive
              ? {
                  ...withRootTurn,
                  backendReportedActive: true,
                  lastTouchedAt: nextLastTouchedAt,
                  staleThinkingRecheckAt: undefined,
                }
              : withRootTurn;
          }

          return {
            ...withRootTurn,
            activeTurnId: turnId,
            activeTurnStartedAt: startedAt,
            activeTurnStartedSequence:
              turnId
                ? withRootTurn.activeTurnStartedSequence?.turnId === turnId
                  ? withRootTurn.activeTurnStartedSequence
                  : { turnId, sequence: withRootTurn.nextLiveEntrySequence }
                : withRootTurn.activeTurnStartedSequence,
            backendReportedActive: true,
            confirmedActiveTurnId: turnId,
            expectOwnUpdate: true,
            interacted: retainTranscript || withRootTurn.interacted,
            lastTouchedAt: nextLastTouchedAt,
            staleThinkingRecheckAt: undefined,
          };
        }

        if (event.notification.method === "mcpServer/elicitation/complete") {
          const pending = current.pendingMcpInteraction;
          const pendingMcpResolved = pending?.mode === "url" && matchesMcpElicitationCompletion({
            serverName: pending.serverName, requestId: pending.requestId, elicitationId: pending.url?.elicitationId,
          }, event.notification.params);
          if (!pendingMcpResolved) {
            return current;
          }
          const hasActiveTurnAfterResolve = Boolean(current.activeTurnId);
          return {
            ...current,
            lastTouchedAt: nextLastTouchedAt,
            pendingMcpInteraction: undefined,
            pendingStatusText: hasActiveTurnAfterResolve ? "Thinking" : undefined,
          };
        }

        if (
          event.notification.method === "serverRequest/resolved" &&
          "requestId" in event.notification.params
        ) {
          const pendingRequestResolved =
            current.pendingRequest?.params.requestId === event.notification.params.requestId;
          const pendingMcpResolved =
            current.pendingMcpInteraction?.requestId === event.notification.params.requestId;
          const pendingUserInputResolved =
            current.pendingUserInput?.requestId === event.notification.params.requestId;
          const hasActiveTurnAfterResolve = Boolean(current.activeTurnId);
          const resolvedKnownRequest =
            pendingRequestResolved || pendingMcpResolved || pendingUserInputResolved;

          return {
            ...current,
            lastTouchedAt: nextLastTouchedAt,
            pendingRequest:
              pendingRequestResolved ? undefined : current.pendingRequest,
            pendingMcpInteraction:
              pendingMcpResolved ? undefined : current.pendingMcpInteraction,
            pendingUserInput:
              pendingUserInputResolved ? undefined : current.pendingUserInput,
            pendingStatusText:
              hasActiveTurnAfterResolve && resolvedKnownRequest
                ? "Thinking"
                : resolvedKnownRequest
                  ? undefined
                  : current.pendingStatusText,
          };
        }

        if (event.notification.method === "item/completed") {
          const assistantTurn = buildTurnMetadata({
            fallbackId:
              typeof event.notification.params.turnId === "string"
                ? event.notification.params.turnId
                : current.activeTurnId,
            fallbackStartedAt: current.activeTurnStartedAt,
            fallbackStatus: "in_progress",
          });
          const item = getNotificationItem(event.notification.params);
          const transientTaskMonitorItem = isTransientTaskMonitorItem(item);
          const browserDraft = typeof item?.id === "string" ? current.browserCompletionDrafts?.get(item.id) : undefined;
          const assistantMessageEntry = !retainTranscript || transientTaskMonitorItem
            ? undefined
            : projectCompletedAssistantMessageEntry({
                itemParams: event.notification.params,
                rendererImageParts: event.rendererImageParts,
                turn: assistantTurn,
              });
          const taskMonitorUsageEntry = item && !transientTaskMonitorItem
            ? buildTaskMonitorUsageActivityEntry({
                id: `${item.id ?? event.notification.params.turnId ?? "monitor"}:usage`,
                item,
                turn: assistantTurn,
              })
            : undefined;
          if (assistantMessageEntry) {
            const observedMessage = current.pendingAssistantMessage?.id === assistantMessageEntry.id
              ? current.pendingAssistantMessage
              : browserDraft
                ?? current.optimisticEntries.find((entry) => entry.id === assistantMessageEntry.id)
                ?? current.response?.replay.entries.find((entry) => entry.id === assistantMessageEntry.id);
            let deliveredEntry = assistantMessageEntry;
            if (observedMessage?.type === "message" && isCorrespondenceMessage(assistantMessageEntry)
              && isCorrespondenceMessage(observedMessage)) {
              deliveredEntry = applyCorrespondenceRevision(observedMessage, assistantMessageEntry, true);
              if (deliveredEntry === observedMessage) return current;
            }
            const sequence = readRendererSequence(observedMessage) ?? current.nextLiveEntrySequence;
            const completedEntry = withRendererSequence(deliveredEntry, sequence);
            const responseWithUsage = taskMonitorUsageEntry
              ? appendThreadEntries(
                  current.response,
                  {
                    backend: event.backend,
                    threadId: notificationThreadId,
                  },
                  [taskMonitorUsageEntry]
                )
              : current.response;
            const promotedAssistantOptimisticMessages = current.optimisticEntries.filter(
              (entry): entry is AppServerThreadMessageEntry => entry.type === "message"
            );
            for (const entry of promotedAssistantOptimisticMessages) {
              recordLiveItemVersion(entry.id);
            }
            if (taskMonitorUsageEntry) {
              recordLiveItemVersion(taskMonitorUsageEntry.id);
            }
            const nextResponse = appendMessageEntries(
              responseWithUsage,
              {
                backend: event.backend,
                threadId: notificationThreadId,
              },
              [
                ...promotedAssistantOptimisticMessages,
                completedEntry,
              ]
            );

            return {
              ...current,
              expectOwnUpdate: true,
              interacted: true,
              lastTouchedAt: nextLastTouchedAt,
              optimisticEntries: current.optimisticEntries.filter(
                (entry) => entry.type !== "message"
              ),
              nextLiveEntrySequence: Math.max(current.nextLiveEntrySequence, sequence + 1),
              pendingAssistantMessage:
                current.pendingAssistantMessage?.id === assistantMessageEntry.id
                  ? undefined
                  : current.pendingAssistantMessage,
              browserCompletionDrafts: browserDraft
                ? discardBrowserCompletionDrafts(current.browserCompletionDrafts, (entry) => entry.id === browserDraft.id)
                : current.browserCompletionDrafts,
              response: nextResponse,
            };
          }

          if (taskMonitorUsageEntry) {
            persistFinalizedUsageEntry({
              backend: event.backend,
              desktopApi,
              entry: taskMonitorUsageEntry,
              threadId: notificationThreadId,
            });
          }
          if (!retainTranscript) {
            return current;
          }
          if (browserDraft) {
            return {
              ...current,
              browserCompletionDrafts: discardBrowserCompletionDrafts(
                current.browserCompletionDrafts, (entry) => entry.id === browserDraft.id,
              ),
            };
          }
          if (taskMonitorUsageEntry) {
            recordLiveItemVersion(taskMonitorUsageEntry.id);
            const nextResponse = appendThreadEntries(
              current.response,
              {
                backend: event.backend,
                threadId: notificationThreadId,
              },
              [taskMonitorUsageEntry]
            );

            return {
              ...current,
              expectOwnUpdate: true,
              interacted: true,
              lastTouchedAt: nextLastTouchedAt,
              response: nextResponse,
            };
          }

          if (isContextCompactionItemNotification(event.notification)) {
            // Compaction keeps the transcript, so its boundary row appears now
            // rather than after a reread at the end of the turn.
            const compactionEntry = liveCompactionEntry(
              event.backend,
              item,
              assistantTurn,
            );
            // The owner can store the row before sending it, so a read can
            // already carry it, possibly from before the compaction finished.
            const readEntry = compactionEntry
              ? current.response?.replay.entries.find((entry) => entry.id === compactionEntry.id)
              : undefined;
            if (compactionEntry
              && readEntry?.type === "activity"
              && readEntry.status !== compactionEntry.status) {
              // Like the ACP normalizer, keep a summary the read already
              // streamed when the item that ends compaction carries none.
              const readDetail = readEntry.details[0];
              const keepsReadLabel = !liveCompactionDetailText(event.backend, item)
                && readDetail !== undefined
                && readDetail.label !== LIVE_COMPACTION_IN_PROGRESS_LABEL;
              return {
                ...current,
                activeTurnId: current.activeTurnId ?? event.notification.params.turnId,
                confirmedActiveTurnId:
                  current.confirmedActiveTurnId ?? event.notification.params.turnId,
                expectOwnUpdate: true,
                interacted: true,
                lastTouchedAt: nextLastTouchedAt,
                // A failed or stopped compaction sends no `thread/compacted`
                // to clear the status this item's start set.
                pendingStatusText:
                  current.activeTurnId || event.notification.params.turnId
                    ? "Thinking"
                    : undefined,
                response: appendThreadEntries(
                  current.response,
                  { backend: event.backend, threadId: notificationThreadId },
                  [{
                    ...readEntry,
                    summary: compactionEntry.summary,
                    status: compactionEntry.status,
                    ...(compactionEntry.tone ? { tone: compactionEntry.tone } : {}),
                    details: keepsReadLabel
                      ? [{ ...readDetail, status: compactionEntry.status }]
                      : compactionEntry.details,
                  }],
                ),
              };
            }
            if (compactionEntry && !readEntry) {
              const flushed = flushPendingAssistantToOptimistic(current);
              // A compaction's `item/started` only sets the status text, so
              // its row first appears here.
              const sequence = flushed.nextLiveEntrySequence;
              // A read issued before this row cannot carry it, so keep the row
              // after its turn ends until a read does.
              for (const detail of compactionEntry.details) {
                recordLiveItemVersion(detail.id);
              }
              return {
                ...flushed,
                activeTurnId: flushed.activeTurnId ?? event.notification.params.turnId,
                confirmedActiveTurnId:
                  flushed.confirmedActiveTurnId ?? event.notification.params.turnId,
                expectOwnUpdate: true,
                interacted: true,
                lastTouchedAt: nextLastTouchedAt,
                nextLiveEntrySequence: sequence + 1,
                optimisticEntries: mergeItems(flushed.optimisticEntries, [
                  withRendererSequence(compactionEntry, sequence),
                ]),
                pendingStatusText:
                  flushed.activeTurnId || event.notification.params.turnId
                    ? "Thinking"
                    : undefined,
              };
            }
            return {
              ...current,
              activeTurnId: current.activeTurnId ?? event.notification.params.turnId,
              confirmedActiveTurnId:
                current.confirmedActiveTurnId ?? event.notification.params.turnId,
              expectOwnUpdate: true,
              interacted: true,
              lastTouchedAt: nextLastTouchedAt,
              pendingStatusText:
                current.activeTurnId || event.notification.params.turnId
                  ? "Thinking"
                  : undefined,
            };
          }

          const reviewEntry = reviewEntryFromCompletedItem(event.notification.params);
          if (reviewEntry) {
            const existingReview =
              current.response?.replay.entries.find(
                (entry) =>
                  entry.id === reviewEntry.id
                  || (entry.type === "review" && reviewEntriesMatch(entry, reviewEntry)),
              )
              ?? current.optimisticEntries.find(
                (entry) =>
                  entry.id === reviewEntry.id
                  || (entry.type === "review" && reviewEntriesMatch(entry, reviewEntry)),
              );
            const reviewSequence =
              readRendererSequence(existingReview) ?? current.nextLiveEntrySequence;
            const sequencedReviewEntry = withRendererSequence(reviewEntry, reviewSequence);
            const nextResponse = appendThreadEntries(
              current.response,
              {
                backend: event.backend,
                threadId: notificationThreadId,
              },
              [sequencedReviewEntry]
            );

            return {
              ...current,
              activeTurnId:
                sequencedReviewEntry.turn?.status === "in_progress" && sequencedReviewEntry.turn.id
                  ? sequencedReviewEntry.turn.id
                  : current.activeTurnId,
              activeTurnStartedAt:
                sequencedReviewEntry.turn?.status === "in_progress" && sequencedReviewEntry.turn.id
                  ? current.activeTurnStartedAt ?? Date.now()
                  : current.activeTurnStartedAt,
              confirmedActiveTurnId:
                sequencedReviewEntry.turn?.status === "in_progress" && sequencedReviewEntry.turn.id
                  ? sequencedReviewEntry.turn.id
                  : current.confirmedActiveTurnId,
              expectOwnUpdate: true,
              interacted: true,
              lastTouchedAt: nextLastTouchedAt,
              nextLiveEntrySequence: Math.max(
                current.nextLiveEntrySequence,
                reviewSequence + 1,
              ),
              // The live item replaces the placeholder, but a thread/read
              // snapshot can still omit it. Retain it until hydration returns
              // a matching terminal review; pruning then retires it.
              // Merge only the pending entries here, never the full transcript.
              optimisticEntries: mergeTranscriptEntries(
                current.optimisticEntries,
                [sequencedReviewEntry],
              ),
              response: nextResponse,
            };
          }

          if (item && item.type === "reasoning" && typeof item.id === "string" && item.id.trim()) {
            const turn = buildTurnMetadata({
              fallbackId:
                typeof event.notification.params.turnId === "string"
                  ? event.notification.params.turnId
                  : current.activeTurnId,
              fallbackStartedAt: current.activeTurnStartedAt,
              fallbackStatus: "completed",
            });
            return upsertLiveReasoningEntry(current, {
              itemId: item.id.trim(),
              item,
              completed: true,
              now: nextLastTouchedAt,
              status: "completed",
              turn,
            });
          }

          const details = item ? normalizeCommandDetailIds(
            event.backend, buildLiveToolDetails(item, event.rendererImageParts, event.notification.method),
          ) : [];
          if (details.length > 0) {
            const turn = buildTurnMetadata({
              fallbackId:
                typeof event.notification.params.turnId === "string"
                  ? event.notification.params.turnId
                  : current.activeTurnId,
              fallbackStartedAt: current.activeTurnStartedAt,
              fallbackStatus: "completed",
            });
            const detail = details[0];
            const historyIndex = loadedHistoryIndexesRef.current[targetThreadKey];
            if (details.length === 1 && detail?.outputFiles?.length && turn?.id && current.loadedHistory && historyIndex) {
              const warmRows = current.response && getReplayActivityIndex(current.response.replay.entries).byDetailId.get(detail.id);
              if (!warmRows?.some((row) => row.turn?.id === turn.id)) {
                const revised = reviseArchivedOutputFiles(current.loadedHistory, historyIndex, turn.id, detail);
                if (revised === current.loadedHistory) return current;
                if (revised) return { ...current, loadedHistory: revised, lastTouchedAt: nextLastTouchedAt };
              }
            }
            return upsertLiveActivityEntry(current, {
              details,
              codexItemId: event.backend === "codex" && typeof item?.id === "string" ? item.id : undefined,
              now: nextLastTouchedAt,
              threadId: notificationThreadId,
              turn,
            });
          }
        }

        if (event.notification.method === "turn/completed") {
          const rawTurnId =
            typeof event.notification.params.turn?.id === "string"
            && event.notification.params.turn.id.trim()
              ? event.notification.params.turn.id
              : event.notification.params.turnId ?? current.activeTurnId;
          const terminalTurn = buildTurnMetadata({
            fallbackId: event.notification.params.turnId ?? current.activeTurnId,
            fallbackRootTurnId: rawTurnId ? current.turnRootIds?.get(rawTurnId) : undefined,
            fallbackStatus: "completed",
            turn: event.notification.params.turn,
          });
          const turnId = terminalTurn?.id;
          const completedRootTurnId =
            typeof terminalTurn?.rootTurnId === "string" ? terminalTurn.rootTurnId : undefined;
          const nextTurnRootIds = rememberTurnRootId(
            current.turnRootIds,
            turnId,
            completedRootTurnId,
          );
          const pendingUsage = turnId === undefined ? undefined : current.pendingUsageByTurn?.get(turnId);
          const startedAt = (turnId === current.activeTurnId ? current.activeTurnStartedAt : undefined)
            ?? pendingUsage?.entry.turn?.startedAt;
          const completedTurn = terminalTurn && terminalTurn.startedAt === undefined && startedAt !== undefined
            ? { ...terminalTurn, startedAt }
            : terminalTurn;
          const completedTurnMatchesActive = terminalTurnMatchesActiveTurn(
            current,
            completedTurn?.id,
            event.relatedReviewTurnId,
          );
          // A related review ID can settle the session without owning another
          // turn's pending transcript items.
          const completedTurnOwnsPendingItems = terminalTurnMatchesActiveTurn(current, completedTurn?.id, undefined);
          if (completedTurnMatchesActive && completedTurn?.id) {
            consumedOptimisticActiveTurnKeysRef.current.add(
              `${targetThreadKey}:${completedTurn.id}`
            );
          }
          const completedUsageActivity = completedTurn && pendingUsage
            ? { ...pendingUsage.entry, turn: completedTurn }
            : undefined;
          const pendingUsageByTurn = removePendingTurnUsage(current.pendingUsageByTurn, turnId);
          const browserCompletionDrafts = discardBrowserCompletionDrafts(
            current.browserCompletionDrafts,
            (entry) => entry.turn?.id === turnId,
          );
          const settledLifecycle = completedTurnMatchesActive ? {
            activeTurnId: undefined,
            activeTurnStartedAt: undefined,
            backendReportedActive: false,
            confirmedActiveTurnId: undefined,
            staleThinkingRecheckAt: undefined,
            completionHydrationRetries: 0,
            pendingAssistantMessage: undefined,
            ...(completedTurn ? {
              recentlyCompletedTurnUsage: {
                accumulator: pendingUsage?.accumulator,
                ...(!retainTranscript && completedUsageActivity ? { entry: completedUsageActivity } : {}),
                turn: completedTurn,
              },
            } : {}),
            ...pendingCardsAfterTurnEnd(current),
            transientMessage: undefined,
          } : {};
          persistFinalizedUsageEntry({
            backend: event.backend,
            desktopApi,
            entry: completedUsageActivity,
            threadId: notificationThreadId,
          });
          if (!retainTranscript) {
            return {
              ...current,
              ...settledLifecycle,
              ...(nextTurnRootIds ? { turnRootIds: nextTurnRootIds } : {}),
              pendingUsageByTurn,
              browserCompletionDrafts,
              lastTouchedAt: nextLastTouchedAt,
            };
          }
          const liveToolItemIds = new Set(
            Object.keys(liveToolItemsRef.current[targetThreadKey] ?? {}),
          );
          const completedTurnHasReview = hasReviewEntryForTurn(
            current.response,
            completedTurn?.id
          );
          const completedTurnText = readCompletedTurnText(event.notification.params);
          const pendingAssistantId = current.pendingAssistantMessage?.id;
          const existingPendingResponseMessage = pendingAssistantId
            ? current.response?.replay.entries.findLast(
                (entry): entry is AppServerThreadMessageEntry =>
                  entry.type === "message"
                  && entry.role === "assistant"
                  && entry.id === pendingAssistantId
                  && (!completedTurn?.id || !entry.turn?.id || entry.turn.id === completedTurn.id),
              )
            : undefined;
          const pendingAssistantPhase =
            current.pendingAssistantMessage?.phase ?? existingPendingResponseMessage?.phase;
          const pendingAssistantText =
            current.pendingAssistantMessage
              ? existingPendingResponseMessage
                && existingPendingResponseMessage.text.startsWith(current.pendingAssistantMessage.text)
                && existingPendingResponseMessage.text.length > current.pendingAssistantMessage.text.length
                ? existingPendingResponseMessage.text
                : current.pendingAssistantMessage.text
              : undefined;
          // item/completed stores the final message and clears its pending
          // delta before turn/completed, whose items can legitimately be empty.
          // Do not let an earlier hydrated snapshot of the same itemId override
          // a live pendingAssistantMessage whose deltas overtook that read.
          const storedFinalText = current.response?.replay.entries.findLast(
            (entry): entry is AppServerThreadMessageEntry =>
              entry.type === "message" && entry.role === "assistant"
              && entry.id !== pendingAssistantId
              && (entry.phase === "final"
                || (event.backend.startsWith("acp:") && entry.phase === "partial"))
              && Boolean(completedTurn?.id) && entry.turn?.id === completedTurn?.id,
          )?.text;
          const completedText =
            completedTurnHasReview
              ? undefined
              : completedTurnText ?? storedFinalText ?? pendingAssistantText;
          const shouldAppendFinalMessage = Boolean(
            completedText &&
              pendingAssistantText !== completedText &&
              !hasCompletedAssistantMessageForTurn(
                current.response,
                completedTurn?.id,
                completedText,
                current.pendingAssistantMessage
              )
          );
          const unphasedAssistantCompletionPhase =
            shouldAppendFinalMessage ? "commentary" : undefined;
          const shouldHydrateUnknownPhaseAssistant =
            !completedTurnText &&
            Boolean(
              !completedTurnHasReview &&
              current.pendingAssistantMessage &&
                pendingAssistantPhase === undefined
            );
          const promotedPendingAssistantMessage =
            current.pendingAssistantMessage
            && (
              (pendingAssistantPhase && !current.pendingAssistantMessage.phase)
              || (pendingAssistantText !== undefined && pendingAssistantText !== current.pendingAssistantMessage.text)
            )
              ? {
                  ...current.pendingAssistantMessage,
                  ...(pendingAssistantPhase ? { phase: pendingAssistantPhase } : {}),
                  ...(pendingAssistantText !== undefined ? { text: pendingAssistantText } : {}),
                }
              : current.pendingAssistantMessage;
          const nextEntries = [
            ...current.optimisticEntries
              .filter((entry): entry is AppServerThreadMessageEntry => entry.type === "message")
              .map((entry) => {
                if (
                  entry.role === "user"
                  && !entry.turn
                  && completedTurn
                  && completedTurnOwnsPendingItems
                  && (!readSentTurnId(entry) || readSentTurnId(entry) === completedTurn.id)
                ) {
                  return {
                    ...entry,
                    turn: completedTurn,
                  };
                }
                if (entry.turn?.id !== completedTurn?.id) {
                  return entry;
                }

                const phase = unphasedAssistantCompletionPhase ?? entry.phase;
                return withCompletedAssistantTimestamp(
                  withTurnMetadataAndPhase(
                    entry,
                    completedTurn,
                    unphasedAssistantCompletionPhase
                  ),
                  {
                    completedAt: completedTurn?.completedAt ?? nextLastTouchedAt,
                    phase,
                  }
                );
              }),
            ...(promotedPendingAssistantMessage && completedTurnOwnsPendingItems
              ? completedTurnHasReview
                ? []
                : [
                  withCompletedAssistantTimestamp(
                    withTurnMetadataAndPhase(
                      promotedPendingAssistantMessage,
                      completedTurn,
                      unphasedAssistantCompletionPhase
                    ),
                    {
                      completedAt: completedTurn?.completedAt ?? nextLastTouchedAt,
                      phase:
                        unphasedAssistantCompletionPhase ??
                        promotedPendingAssistantMessage.phase,
                    }
                  ),
                ]
              : []),
          ];

          const syntheticFinalSequence = current.nextLiveEntrySequence;
          if (shouldAppendFinalMessage && completedText) {
            nextEntries.push(
              withRendererSequence(
                {
                  type: "message",
                  id: `${event.notification.params.turnId}:assistant`,
                  role: "assistant",
                  phase: "final",
                  ...(completedTurn ? { turn: completedTurn } : {}),
                  text: completedText,
                  createdAt: completedTurn?.completedAt ?? nextLastTouchedAt,
                },
                syntheticFinalSequence
              )
            );
          }
          for (const entry of nextEntries) {
            recordLiveItemVersion(entry.id);
          }
          if (completedUsageActivity) {
            recordLiveItemVersion(completedUsageActivity.id);
          }

          const promotedFinalMessageId = findPromotableAcpPartialReplyId({
            backend: event.backend,
            completedTurn,
            entries: [
              ...(current.response?.replay.entries ?? []),
              ...nextEntries,
            ],
            shouldAppendFinalMessage,
          });
          const settledNextEntries = promotedFinalMessageId
            ? nextEntries.map((entry) =>
                entry.id === promotedFinalMessageId
                  ? { ...entry, phase: "final" as const }
                  : entry
              )
            : nextEntries;

          const responseWithCompletedTurn = withCompletedResponseTurnMetadata(
            current.response,
            completedTurn,
            unphasedAssistantCompletionPhase,
            liveToolItemIds,
            promotedFinalMessageId,
            current.optimisticEntries,
          );
          const nextResponse =
            settledNextEntries.length > 0
              ? appendMessageEntries(
                  responseWithCompletedTurn,
                  {
                    backend: event.backend,
                    threadId: notificationThreadId,
                  },
                  settledNextEntries
                )
              : responseWithCompletedTurn ?? current.response;
          const shouldInvalidateHydration =
            (!completedText || shouldHydrateUnknownPhaseAssistant) &&
            !hasHydratedTranscriptContent({
              ...current,
              optimisticEntries: [],
              pendingAssistantMessage: undefined,
              pendingMcpInteraction: undefined,
              pendingRequest: undefined,
              pendingUserInput: undefined,
              response: nextResponse,
            });
          const retainedLiveEntryStore =
            retainedLiveEntriesRef.current[targetThreadKey];
          const settledReplayDetailsById = completedTurn
            ? collectTerminalLiveActivityDetails(
                responseWithCompletedTurn?.replay.entries,
                completedTurn.id,
              )
            : undefined;
          const remainingOptimisticEntries = current.optimisticEntries
            .filter((entry) => entry.type !== "message")
            .map((entry) =>
              entry.turn?.id === completedTurn?.id && completedTurn
                ? settleTurnActivity(
                    entry,
                    completedTurn,
                    liveToolItemIds,
                    settledReplayDetailsById,
                  )
                : entry
            );
          if (completedTurnMatchesActive && nextResponse && current.hydratedFromOwner
            && !current.loading && !current.loadingMore && nextResponse.replay.entries.length > 2 * WARM_TAIL_ROWS
            && retainedPrefixSource !== session) {
            retainedPrefixSource = session;
            const index = loadedHistoryIndexesRef.current[targetThreadKey] ?? createTranscriptHistoryIndex();
            const usage = tailUsageDisplayRef.current;
            const retainedLiveSnapshot = retainedLiveEntryStore
              ? [...retainedLiveEntryStore.values()]
              : [];
            retainedPrefix = retainSettledTranscriptPrefix(
              nextResponse,
              current.loadedHistory,
              index,
              usage?.threadKey === targetThreadKey && usage.revision === nextResponse.display?.revision ? usage.entries : [],
              retainedLiveSnapshot.length > 0
                ? [...remainingOptimisticEntries, ...retainedLiveSnapshot]
                : remainingOptimisticEntries,
              completedTurn?.id,
            );
            if (retainedPrefix) loadedHistoryIndexesRef.current[targetThreadKey] = index;
          }
          const settledOptimisticEntries = retainedPrefix
            ? remainingOptimisticEntries.filter(
                (entry) =>
                  !retainedPrefix?.settledIds.has(entry.id)
                  && !(entry.turn?.id && retainedPrefix?.settledTurns.has(entry.turn.id)),
              )
            : remainingOptimisticEntries;
          let didCompleteRetainedLiveEntry = false;
          if (retainedLiveEntryStore) {
            if (retainedPrefix) {
              for (const [entryId, entry] of retainedLiveEntryStore) {
                if (
                  retainedPrefix.settledIds.has(entryId)
                  || (entry.turn?.id && retainedPrefix.settledTurns.has(entry.turn.id))
                ) {
                  retainedLiveEntryStore.delete(entryId);
                  didCompleteRetainedLiveEntry = true;
                }
              }
              if (retainedLiveEntryStore.size === 0) {
                delete retainedLiveEntriesRef.current[targetThreadKey];
              }
            }
            if (completedTurn && retainedLiveEntryStore.size > 0) {
              for (const [entryId, entry] of retainedLiveEntryStore) {
                if (entry.turn?.id !== completedTurn.id) {
                  continue;
                }
                const completedEntry = entry.type === "message"
                  ? withCompletedAssistantTimestamp(
                      withTurnMetadataAndPhase(
                        entry,
                        completedTurn,
                        unphasedAssistantCompletionPhase,
                      ),
                      {
                        completedAt:
                          completedTurn.completedAt ?? nextLastTouchedAt,
                        phase:
                          unphasedAssistantCompletionPhase ?? entry.phase,
                      },
                    )
                  : settleTurnActivity(
                      entry,
                      completedTurn,
                      liveToolItemIds,
                    );
                retainedLiveEntryStore.set(entryId, completedEntry);
                didCompleteRetainedLiveEntry = true;
              }
            }
          }
          return {
            ...current,
            ...settledLifecycle,
            ...(nextTurnRootIds ? { turnRootIds: nextTurnRootIds } : {}),
            pendingUsageByTurn,
            browserCompletionDrafts,
            expectOwnUpdate: true,
            hydratedUpdatedAt:
              !completedText ||
              shouldInvalidateHydration ||
              shouldHydrateUnknownPhaseAssistant
                ? undefined
                : current.hydratedUpdatedAt,
            interacted: true,
            lastTouchedAt: nextLastTouchedAt,
            needsHydrationAfterCompletion:
              completedTurnMatchesActive
                ? !completedText || shouldHydrateUnknownPhaseAssistant
                : current.needsHydrationAfterCompletion ||
                  !completedText ||
                  shouldHydrateUnknownPhaseAssistant,
            nextLiveEntrySequence:
              shouldAppendFinalMessage && completedText
                ? current.nextLiveEntrySequence + 1
                : current.nextLiveEntrySequence,
            retainedLiveEntryCount: retainedLiveEntryStore
              ? retainedLiveEntryStore.size
              : 0,
            retainedLiveEntryVersion:
              current.retainedLiveEntryVersion
              + (didCompleteRetainedLiveEntry ? 1 : 0),
            optimisticEntries:
              completedUsageActivity
                ? mergeFinalizedUsageEntry(
                    settledOptimisticEntries,
                    completedUsageActivity
                  )
                : settledOptimisticEntries,
            ...(retainedPrefix ? {
              loadedHistory: retainedPrefix.history,
              providerPageTurnIds: current.providerPageTurnIds
                && new Set([...current.providerPageTurnIds].filter((id) => retainedPrefix?.tailTurns.has(id))),
            } : {}),
            response: retainedPrefix?.response ?? nextResponse,
          };
        }

        if (event.notification.method === "turn/failed" || event.notification.method === "turn/cancelled") {
          const turnId = event.notification.params.turnId;
          const terminalRootTurnId =
            typeof event.notification.params.turn?.rootTurnId === "string"
              ? event.notification.params.turn.rootTurnId
              : undefined;
          const sessionWithRootTurn = recordSessionTurnRootId(current, turnId, terminalRootTurnId);
          const pendingUsageByTurn = removePendingTurnUsage(sessionWithRootTurn.pendingUsageByTurn, turnId ?? sessionWithRootTurn.activeTurnId);
          const browserCompletionDrafts = discardBrowserCompletionDrafts(
            sessionWithRootTurn.browserCompletionDrafts,
            (entry) => entry.turn?.id === (turnId ?? sessionWithRootTurn.activeTurnId),
          );
          if (
            !terminalTurnMatchesActiveTurn(
              sessionWithRootTurn,
              turnId,
              event.relatedReviewTurnId,
            )
          ) {
            return pendingUsageByTurn === sessionWithRootTurn.pendingUsageByTurn
              && browserCompletionDrafts === sessionWithRootTurn.browserCompletionDrafts
              ? sessionWithRootTurn
              : { ...sessionWithRootTurn, pendingUsageByTurn, browserCompletionDrafts };
          }
          if (turnId) {
            consumedOptimisticActiveTurnKeysRef.current.add(
              `${targetThreadKey}:${turnId}`
            );
          }

          // The failure is now surfaced durably: the backend registry
          // records it on the thread overlay (rendered as a persistent
          // `turn-failed:` transcript entry) and App raises a sticky toast.
          // Do NOT set the transient `error` here — it rendered a red line
          // that the very next `readThread` reconciliation wiped, which is
          // exactly the "appears then vanishes" flash we're fixing.
          return {
            ...sessionWithRootTurn,
            activeTurnId: undefined,
            activeTurnStartedAt: undefined,
            backendReportedActive: false,
            confirmedActiveTurnId: undefined,
            completionHydrationRetries: 0,
            expectOwnUpdate: false,
            lastTouchedAt: nextLastTouchedAt,
            needsHydrationAfterCompletion: false,
            pendingAssistantMessage: undefined,
            browserCompletionDrafts,
            pendingUsageByTurn,
            recentlyCompletedTurnUsage: undefined,
            ...pendingCardsAfterTurnEnd(sessionWithRootTurn),
          };
        }

        if (event.notification.method === "thread/status/changed") {
          const statusType =
            typeof event.notification.params.status === "object" &&
            event.notification.params.status !== null &&
            "type" in event.notification.params.status
              ? event.notification.params.status.type
              : undefined;

          if (statusType === "active") {
            return {
              ...current,
              backendReportedActive: true,
              lastTouchedAt: nextLastTouchedAt,
              staleThinkingRecheckAt: undefined,
            };
          }

          if (isInactiveThreadStatus(statusType)) {
            if (current.pendingReviewSubmissions) {
              return {
                ...current,
                backendReportedActive: false,
                staleThinkingRecheckAt: undefined,
              };
            }
            const shouldRecheckStaleThinking =
              hasThinkingState({ ...current, backendReportedActive: false })
              && !hasPendingInteraction(current);
            if (shouldRecheckStaleThinking) {
              return {
                ...current,
                backendReportedActive: false,
                lastTouchedAt: nextLastTouchedAt,
                staleThinkingRecheckAt: (event.federationTarget ?? readRendererFederationTarget())?.scope === "remote"
                  ? undefined : nextLastTouchedAt + OWN_UPDATE_IDLE_GRACE_MS,
              };
            }

            return {
              ...current,
              activeTurnId: undefined,
              activeTurnStartedAt: undefined,
              backendReportedActive: false,
              confirmedActiveTurnId: undefined,
              lastTouchedAt: nextLastTouchedAt,
              pendingAssistantMessage: undefined,
              browserCompletionDrafts: undefined,
              pendingStatusText: current.pendingMcpInteraction?.workflowApproval ? "Waiting for MCP approval" : undefined,
            };
          }
        }

        if (resetsTranscript) {
          delete loadedHistoryIndexesRef.current[targetThreadKey];
          observedLiveTurnIdsRef.current.delete(targetThreadKey);
          discontinuousStreamKeysRef.current.add(targetThreadKey);
          return {
            ...current,
            activeTurnId: undefined,
            activeTurnStartedAt: undefined,
            confirmedActiveTurnId: undefined,
            contextWindow: event.backend === "claude" ? current.contextWindow : undefined,
            failedHydrationVersion: undefined,
            failedRead: undefined,
            // Live rows can rebuild `response` before the next read, and the
            // active-turn guard then holds that read back until the turn
            // ends, leaving only post-reset rows on screen. Without an owner
            // snapshot the selection effect reads the thread regardless.
            hydratedFromOwner: undefined,
            hydratedUpdatedAt: undefined,
            lastTouchedAt: nextLastTouchedAt,
            loadedHistory: undefined,
            loading: false,
            loadingMore: false,
            providerPageTurnIds: undefined,
            providerPageAnchorTurnId: undefined,
            browserCompletionDrafts: undefined,
            pendingUsageByTurn: undefined,
            pendingStatusText: undefined,
            response: undefined,
          };
        }

        if (event.notification.method === "thread/compacted") {
          // Claude reports the new fill itself; another backend's old fill no
          // longer describes the compacted context.
          const contextWindow = event.backend === "claude" ? current.contextWindow : undefined;
          // A backend can end compaction with this notice alone, without
          // completing the item that set the status.
          const pendingStatusText = current.pendingStatusText === "Compacting context"
            ? current.activeTurnId ? "Thinking" : undefined
            : current.pendingStatusText;
          if (contextWindow === current.contextWindow
            && pendingStatusText === current.pendingStatusText) {
            return current;
          }
          return { ...current, contextWindow, pendingStatusText };
        }

        if (event.notification.method === "thread/pricing/updated") {
          if (event.notification.params.displayInvalidated) return current;
          return {
            ...current,
            lastTouchedAt: nextLastTouchedAt,
            response: current.response
              ? {
                  ...current.response,
                  pricing: event.notification.params.pricing,
                }
              : current.response,
          };
        }

        if (event.notification.method === "thread/toolAccounting/updated") {
          if (event.notification.params.displayInvalidated) return current;
          return {
            ...current,
            lastTouchedAt: nextLastTouchedAt,
            response: current.response
              ? {
                  ...current.response,
                  toolAccounting: event.notification.params.toolAccounting,
                }
              : current.response,
          };
        }

        if (event.notification.method === "thread/subAgents/updated") {
          const correlatedTurn = event.notification.params.correlatedTurn;
          if (
            correlatedTurn
            && typeof correlatedTurn.turnId === "string"
            && typeof correlatedTurn.rootTurnId === "string"
          ) {
            return recordSessionTurnRootId(
              current,
              correlatedTurn.turnId,
              correlatedTurn.rootTurnId,
            );
          }
          return current;
        }

        if (event.notification.method === "thread/contextWindow/updated") {
          // A fill-only report from Claude or ACP. Replace the indicator
          // without touching turn usage: leaving the cumulative fields unset
          // keeps deriveTurnUsageBaseline on its total - last path.
          if (!liveContextWindow || (event.notification.params.source === "session" && current.contextWindow)) return current;
          return {
            ...current,
            contextWindow:
              !liveContextWindow.cost && current.contextWindow?.cost
                ? { ...liveContextWindow, cost: current.contextWindow.cost }
                : liveContextWindow,
            lastTouchedAt: nextLastTouchedAt,
          };
        }

        if (event.notification.method === "thread/tokenUsage/updated") {
          const contextWindow = liveTokenUsageContextWindow;
          const notificationTurnId =
            typeof event.notification.params.turnId === "string"
              ? event.notification.params.turnId
              : undefined;
          const recentlyCompletedTurnUsage =
            !notificationTurnId && !current.activeTurnId
              ? current.recentlyCompletedTurnUsage
              : undefined;
          const resolvedTurnId =
            notificationTurnId
            ?? current.activeTurnId
            ?? recentlyCompletedTurnUsage?.turn.id;
          const knownTurnUsage = findKnownTurnUsageMetadata(current, resolvedTurnId);
          const usageBelongsToActiveTurn = resolvedTurnId !== undefined && resolvedTurnId === current.activeTurnId;
          const turn = buildTurnMetadata({
            fallbackId: resolvedTurnId,
            fallbackStartedAt:
              resolvedTurnId && resolvedTurnId !== current.activeTurnId
                ? knownTurnUsage.turn?.startedAt
                  ?? recentlyCompletedTurnUsage?.turn.startedAt
                : current.activeTurnStartedAt,
            fallbackStatus:
              knownTurnUsage.turn?.status ??
              recentlyCompletedTurnUsage?.turn.status ??
              (usageBelongsToActiveTurn ? "in_progress" : "completed"),
            turn: knownTurnUsage.turn ?? recentlyCompletedTurnUsage?.turn,
          });
          const model = resolveTokenUsageModel({
            backend: event.backend,
            notificationParams: event.notification.params,
            thread,
            threadId: notificationThreadId,
          });
          const serviceTier = resolveTokenUsageServiceTier({
            backend: event.backend,
            notificationParams: event.notification.params,
            thread,
            threadId: notificationThreadId,
          });
          const fastMode = resolveTokenUsageFastMode({
            backend: event.backend,
            notificationParams: event.notification.params,
            thread,
            threadId: notificationThreadId,
          });
          const knownCompletedTurnUsage = Boolean(
            resolvedTurnId &&
              resolvedTurnId !== current.activeTurnId &&
              (knownTurnUsage.isTurnUsage || recentlyCompletedTurnUsage) &&
              isTerminalTurnMetadata(
                knownTurnUsage.turn ?? recentlyCompletedTurnUsage?.turn,
              )
          );
          const usageEntryId = knownCompletedTurnUsage
            ? `live-turn-usage-${turn?.id ?? notificationThreadId}`
            : `live-token-usage-${turn?.id ?? notificationThreadId}`;
          const pricingAt = event.usagePricingAt
            ?? knownTurnUsage.pricingAt
            ?? recentlyCompletedTurnUsage?.turn.completedAt
            ?? Date.now();
          let usageEntry = buildTokenUsageActivityEntry({
            createdAt: knownTurnUsage.createdAt,
            fastMode,
            id: usageEntryId,
            model,
            pricingAt,
            serviceTier,
            ...(knownCompletedTurnUsage ? { summaryPrefix: "Turn usage" } : {}),
            tokenUsage: event.notification.params.tokenUsage,
            turn: mergeKnownTurnMetadata({
              knownTurn: knownTurnUsage.turn,
              turn,
            }),
          });
          let pendingUsageByTurn = current.pendingUsageByTurn;
          const inProgressTurn = usageBelongsToActiveTurn && turn?.status !== "completed" ? turn : undefined;
          const holdUsageUntilTurnCompletes = Boolean(usageEntry && inProgressTurn);
          if (usageEntry && inProgressTurn) {
            const pendingUsage = pendingUsageByTurn?.get(inProgressTurn.id);
            const turnUsage = buildPendingTurnUsage({
              // Grok's final last_token_usage alone is the authoritative turn
              // total. Keep its turn-scoped entry through completion.
              reportsTurnTotal: event.backend === "acp:grok",
              contextWindow: current.contextWindow,
              existing: pendingUsage?.accumulator,
              fastMode,
              model,
              pricingAt,
              serviceTier,
              tokenUsage: event.notification.params.tokenUsage,
              turn: inProgressTurn,
            });
            usageEntry = turnUsage.entry ?? usageEntry;
            pendingUsageByTurn = new Map(pendingUsageByTurn).set(inProgressTurn.id, {
              accumulator: turnUsage.accumulator ?? pendingUsage?.accumulator,
              entry: usageEntry,
            });
          }
          let nextRecentlyCompletedTurnUsage = current.recentlyCompletedTurnUsage;
          const trailingCompletedTurnUsage = Boolean(
            usageEntry && recentlyCompletedTurnUsage && turn?.id,
          );
          if (trailingCompletedTurnUsage && recentlyCompletedTurnUsage && turn) {
            const completedUsage = buildPendingTurnUsage({
              appendLatestUsage: true,
              contextWindow: current.contextWindow,
              existing: recentlyCompletedTurnUsage.accumulator,
              fastMode,
              model,
              pricingAt,
              serviceTier,
              tokenUsage: event.notification.params.tokenUsage,
              turn,
            });
            usageEntry = completedUsage.entry ?? usageEntry;
            nextRecentlyCompletedTurnUsage = {
              ...recentlyCompletedTurnUsage,
              accumulator:
                completedUsage.accumulator
                ?? recentlyCompletedTurnUsage.accumulator,
            };
          }
          if (!contextWindow && !usageEntry) {
            return current;
          }

          const suppressUsageEntry =
            usageEntry && shouldSuppressLiveUsageEntry(current, usageEntry);
          if (usageEntry && !holdUsageUntilTurnCompletes) {
            if (retainTranscript && !suppressUsageEntry) {
              recordLiveItemVersion(usageEntry.id);
            }
            persistFinalizedUsageEntry({
              backend: event.backend,
              desktopApi,
              entry: suppressUsageEntry ? undefined : usageEntry,
              threadId: notificationThreadId,
            });
          }

          return {
            ...current,
            ...(contextWindow
              ? {
                  contextWindow:
                    !contextWindow.cost && current.contextWindow?.cost
                      ? { ...contextWindow, cost: current.contextWindow.cost }
                      : contextWindow,
                }
              : {}),
            expectOwnUpdate:
              usageEntry && !holdUsageUntilTurnCompletes
                ? true
                : current.expectOwnUpdate,
            interacted:
              retainTranscript && usageEntry && !holdUsageUntilTurnCompletes
                ? true
                : current.interacted,
            lastTouchedAt: nextLastTouchedAt,
            optimisticEntries: retainTranscript && usageEntry && !holdUsageUntilTurnCompletes
              ? suppressUsageEntry
                ? current.optimisticEntries
                : mergeFinalizedUsageEntry(
                    current.optimisticEntries,
                    usageEntry,
                    { replaceCompleted: trailingCompletedTurnUsage },
                  )
              : current.optimisticEntries,
            pendingUsageByTurn,
            recentlyCompletedTurnUsage: nextRecentlyCompletedTurnUsage,
          };
        }

        return current;
      });
    });
  }, [
    desktopApi,
    recordRequestResolution,
    schedulePendingDeltaFlush,
    sessionCache,
    takeBufferedStreamingDeltas,
    thread,
    threadKey,
    updateSession,
  ]);

  const selectedPagination =
    selectedSession?.loadedHistory?.pagination
    ?? selectedSession?.response?.replay.pagination;

  const loadOlder = useCallback(async (): Promise<void> => {
    if (
      !thread ||
      !threadKey ||
      !desktopApi?.readThread ||
      selectedSession?.loadingMore ||
      !selectedPagination?.supportsPagination ||
      !selectedPagination.hasPreviousPage ||
      !selectedPagination.previousCursor
    ) {
      return;
    }

    const requestVersion = hydrationsRef.current.get(threadKey)?.requestVersion ?? 0;
    const loadedHistoryResets = selectedSession?.loadedHistoryResets;
    updateSession(threadKey, (current) => ({
      ...current,
      failedRead: undefined,
      lastTouchedAt: Date.now(),
      loadingMore: true,
    }));

    const federationTarget = thread.federation?.ref.target ?? readRendererFederationTarget();
    try {
      const fetchedOlderResponse = await desktopApi.readThread({
        display: {
          resource: "transcript",
          deferReasoningBodies: true,
          ...(federationTarget?.scope === "remote" && !selectedSession?.detailsLoaded
            ? { deferActivityDetails: true }
            : {}),
        },
        backend: thread.source,
        federationTarget,
        threadId: thread.id,
        before: selectedPagination.previousCursor,
        limit: threadHistoryPageLimit(selectedPagination),
      });
      const olderResponse = fetchedOlderResponse.display || fetchedOlderResponse.backend === "acp:antigravity"
        ? normalizeReadThreadResponse(fetchedOlderResponse)
        : fetchedOlderResponse;
      const hasAuthoritativeTurnUsage = olderResponse.pricing?.lines.some(
        (line) =>
          Boolean(line.turnId)
          && line.scope === "turn"
          && line.status !== "superseded"
          && line.turnUsageAttributed !== false,
      );
      let reconciledOlderResponse = hasAuthoritativeTurnUsage
        ? {
            ...olderResponse,
            replay: {
              ...olderResponse.replay,
              entries: reconcileCompletedTurnUsageEntries({
                activeTurnId: selectedSession?.activeTurnId,
                entries: olderResponse.replay.entries,
                lines: olderResponse.pricing?.lines,
                requireExistingTurnUsage: true,
              }),
            },
          }
        : olderResponse;

      // Closed pages carry their owner-prepared totals into the history
      // segment. Streaming rows in the tail never reprocess those pages.
      if (olderResponse.display && !olderResponse.replay.pagination.window && reconciledOlderResponse.replay.entries.length > 0) {
        const base = reconciledOlderResponse.replay.entries;
        const activities = await readThreadUsageDisplay({
          readThread: desktopApi.readThread, thread, target: federationTarget, entries: base,
          isCurrent: () => (hydrationsRef.current.get(threadKey)?.requestVersion ?? 0) === requestVersion,
        }).catch(() => []);
        reconciledOlderResponse = {
          ...reconciledOlderResponse,
          replay: { ...reconciledOlderResponse.replay, entries: applyThreadUsageDisplay(base, activities) },
        };
      }

      if ((hydrationsRef.current.get(threadKey)?.requestVersion ?? 0) !== requestVersion) {
        return;
      }

      const historyIndex =
        loadedHistoryIndexesRef.current[threadKey]
        ?? createTranscriptHistoryIndex();
      loadedHistoryIndexesRef.current[threadKey] = historyIndex;
      let didAppendHistory = false;
      let appendedHistorySource: LoadedTranscriptHistory | undefined;
      let appendedHistory: LoadedTranscriptHistory | undefined;
      updateSession(threadKey, (current) => {
        if ((hydrationsRef.current.get(threadKey)?.requestVersion ?? 0) !== requestVersion) return current;
        // A newest page restarted history while this page was in flight. Its
        // cursor addressed the old window, so the page cannot join the new one.
        if (current.loadedHistoryResets !== loadedHistoryResets) return current;
        if (!current.response) {
          delete loadedHistoryIndexesRef.current[threadKey];
          return {
            ...current,
            lastTouchedAt: Date.now(),
            loadingMore: false,
            providerPageTurnIds: transcriptTurnIds(reconciledOlderResponse.replay.entries),
            response: reconciledOlderResponse,
          };
        }

        const tail = adoptOlderPageIdentities(
          current.response,
          reconciledOlderResponse,
          current.providerPageTurnIds,
          (current.loadedHistory?.entryCount ?? 0) > 0,
        );
        if (!didAppendHistory || appendedHistorySource !== current.loadedHistory) {
          didAppendHistory = true;
          appendedHistorySource = current.loadedHistory;
          appendedHistory = prependTranscriptHistoryPage({
            history: current.loadedHistory,
            index: historyIndex,
            page: reconciledOlderResponse,
            tailEntries: tail.replay.entries,
          });
        }
        const olderEntries = reconciledOlderResponse.replay.entries;
        const tailTurnIds = transcriptTurnIds(tail.replay.entries);
        const latestOlderCreatedAt = latestTranscriptCreatedAt(olderEntries);
        const nextOptimisticEntries = current.optimisticEntries.filter((entry) => {
          if (entry.type !== "review") return true;
          if (hasMatchingReplayReview(olderEntries, entry, true)) return false;
          if (
            entry.turn?.id
            && entry.turn.id !== current.activeTurnId
            && !tailTurnIds.has(entry.turn.id)
            && isCompletedTurnMetadata(entry.turn)
            && typeof entry.createdAt === "number"
            && typeof latestOlderCreatedAt === "number"
            && entry.createdAt <= latestOlderCreatedAt
          ) {
            return false;
          }
          return true;
        });
        return {
          ...current,
          lastTouchedAt: Date.now(),
          loadedHistory: appendedHistory,
          loadingMore: false,
          optimisticEntries:
            nextOptimisticEntries.length === current.optimisticEntries.length
              ? current.optimisticEntries
              : nextOptimisticEntries,
          response: tail,
        };
      });
    } catch (error) {
      if ((hydrationsRef.current.get(threadKey)?.requestVersion ?? 0) !== requestVersion) {
        return;
      }

      updateSession(threadKey, (current) => {
        if ((hydrationsRef.current.get(threadKey)?.requestVersion ?? 0) !== requestVersion) return current;
        if (current.loadedHistoryResets !== loadedHistoryResets) return current;
        return {
          ...current,
          failedRead: failedTranscriptRead(error, "older", federationTarget?.scope === "remote"),
          lastTouchedAt: Date.now(),
          loadingMore: false,
        };
      });
    }
  }, [
    desktopApi,
    selectedPagination,
    selectedSession?.activeTurnId,
    selectedSession?.loadedHistoryResets,
    selectedSession?.loadingMore,
    thread,
    threadKey,
    updateSession,
  ]);

  const addOptimisticUserMessage = useCallback(
    (
      text: string,
      imageParts: AppServerThreadImagePart[] = [],
      turnId?: string,
    ): string => {
      if (!thread || !threadKey) {
        return `optimistic-${Date.now()}`;
      }

      const id = `optimistic-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const createdAt = Date.now();
      const parts: AppServerThreadMessageEntry["parts"] = [
        ...(text ? [{ type: "text" as const, text }] : []),
        ...imageParts,
      ];
      const unsequencedEntry: AppServerThreadMessageEntry = {
        type: "message",
        id,
        role: "user",
        text,
        parts,
        createdAt,
      };
      const bufferedDeltas = takeBufferedStreamingDeltas(threadKey);
      updateSession(threadKey, (rawCurrent) => {
        const current = bufferedDeltas
          ? applyBufferedStreamingDeltas(rawCurrent, bufferedDeltas)
          : rawCurrent;
        // The send takes its place in the observed live order, so rows of an
        // earlier turn that are still live stay above it once it is promoted.
        const optimisticEntry = withRendererSequence(
          unsequencedEntry,
          current.nextLiveEntrySequence,
        );
        const authoritativeEntry =
          findAuthoritativeUserMessageForOptimisticEntry({
            entry: optimisticEntry,
            response: current.response,
            turnId: turnId ?? current.activeTurnId,
          });
        const nextResponse = authoritativeEntry
          ? appendMessageEntries(
              current.response,
              {
                backend: thread.source,
                threadId: thread.id,
              },
              [
                mergeCompletedUserMessageWithOptimisticEntry(
                  authoritativeEntry,
                  [optimisticEntry],
                ),
              ],
            )
          : current.response;

        return {
          ...current,
          expectOwnUpdate: true,
          interacted: true,
          lastTouchedAt: Date.now(),
          nextLiveEntrySequence: authoritativeEntry
            ? current.nextLiveEntrySequence
            : current.nextLiveEntrySequence + 1,
          optimisticEntries: authoritativeEntry
            ? current.optimisticEntries
            : [...current.optimisticEntries, optimisticEntry],
          response: nextResponse,
        };
      });
      return id;
    },
    [takeBufferedStreamingDeltas, thread, threadKey, updateSession]
  );

  const removeOptimisticMessage = useCallback(
    (id: string): void => {
      if (!threadKey) {
        return;
      }

      updateSession(threadKey, (current) => ({
        ...current,
        lastTouchedAt: Date.now(),
        optimisticEntries: current.optimisticEntries.filter((entry) => entry.id !== id),
      }));
    },
    [threadKey, updateSession]
  );

  const bindOptimisticUserMessageToTurn = useCallback(
    (id: string, turnId: string): void => {
      if (!thread || !threadKey) {
        return;
      }

      recordObservedLiveTurn(observedLiveTurnIdsRef.current, threadKey, turnId);

      updateSession(threadKey, (current) => {
        const pending = current.optimisticEntries.find(
          (entry): entry is AppServerThreadMessageEntry =>
            entry.id === id && entry.type === "message"
        );
        if (!pending || readSentTurnId(pending) === turnId) {
          return current;
        }

        const bound: AppServerThreadMessageEntry & SentTurnBinding = {
          ...pending,
          sentTurnId: turnId,
        };
        // The owner can publish its copy before startTurn resolves. A
        // rewritten text did not match it then, so both copies are showing.
        const authoritativeEntry =
          findAuthoritativeUserMessageForOptimisticEntry({
            entry: bound,
            response: current.response,
            turnId,
          });
        if (!authoritativeEntry) {
          return {
            ...current,
            optimisticEntries: current.optimisticEntries.map((entry) =>
              entry.id === id ? bound : entry
            ),
          };
        }

        return {
          ...current,
          lastTouchedAt: Date.now(),
          optimisticEntries: current.optimisticEntries.filter(
            (entry) => entry.id !== id
          ),
          response: appendMessageEntries(
            current.response,
            {
              backend: thread.source,
              threadId: thread.id,
            },
            [
              mergeCompletedUserMessageWithOptimisticEntry(
                authoritativeEntry,
                [bound],
              ),
            ],
          ),
        };
      });
    },
    [thread, threadKey, updateSession]
  );

  const beginReviewSubmission = useCallback(() => {
    if (!threadKey) return undefined;
    const submission = Symbol();
    updateSession(threadKey, (current) => ({
      ...current,
      lastTouchedAt: Date.now(),
      pendingReviewSubmissions: new Set(current.pendingReviewSubmissions).add(submission),
      staleThinkingRecheckAt: undefined,
    }));
    // The promise can settle after selection changes. Release the original
    // thread's reservation and keep any other pending submission busy.
    return () => {
      updateSession(threadKey, (current) => {
        if (!current.pendingReviewSubmissions?.has(submission)) return current;
        const remaining = new Set(current.pendingReviewSubmissions);
        remaining.delete(submission);
        return {
          ...current,
          lastTouchedAt: Date.now(),
          pendingReviewSubmissions: remaining.size > 0 ? remaining : undefined,
        };
      });
    };
  }, [threadKey, updateSession]);

  const addOptimisticReviewEntry = useCallback(
    (displayText: string): string => {
      if (!thread || !threadKey) {
        return `optimistic-review-${Date.now()}`;
      }

      const id = `optimistic-review-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      updateSession(threadKey, (current) => ({
        ...current,
        expectOwnUpdate: true,
        interacted: true,
        lastTouchedAt: Date.now(),
        nextLiveEntrySequence: current.nextLiveEntrySequence + 1,
        optimisticEntries: [
          ...current.optimisticEntries,
          withRendererSequence(
            {
              type: "review",
              id,
              review: displayText,
              displayText,
              createdAt: Date.now(),
            },
            current.nextLiveEntrySequence,
          ),
        ],
      }));
      return id;
    },
    [thread, threadKey, updateSession]
  );

  const bindOptimisticReviewEntryToTurn = useCallback(
    (id: string, turnId: string): void => {
      if (!threadKey) return;

      updateSession(threadKey, (current) => {
        const pending = current.optimisticEntries.find(
          (entry): entry is AppServerThreadReviewEntry =>
            entry.id === id && entry.type === "review"
        );
        if (!pending || pending.turn?.id === turnId) return current;

        const isOwnerHeader = (entry: AppServerThreadEntry): entry is AppServerThreadReviewEntry =>
          entry.type === "review"
          && entry.turn?.id === turnId
          && !isPendingEntryId(entry.id)
          && isReviewStartEntry(entry);
        const replayHeader = current.response?.replay.entries.find(isOwnerHeader);
        const headerAlreadyRetainedOrSettled =
          current.optimisticEntries.some(isOwnerHeader)
          || (replayHeader && replayHeader.turn?.status !== "in_progress");
        // A running read can get here before the receipt and be absent from
        // the next read. Keep that owner's header until replay settles it.
        const fallback = replayHeader
          ? preserveReviewMetadata(pending, replayHeader)
          : { ...pending, turn: { id: turnId } };
        return {
          ...current,
          optimisticEntries: headerAlreadyRetainedOrSettled
            ? current.optimisticEntries.filter((entry) => entry.id !== id)
            : current.optimisticEntries.map((entry) => entry.id === id ? fallback : entry),
        };
      });
    },
    [threadKey, updateSession]
  );

  const upsertLiveTranscriptEntry = useCallback(
    (entry: AppServerThreadEntry): void => {
      if (!threadKey) {
        return;
      }

      const retainedLiveEntryStore =
        retainedLiveEntriesRef.current[threadKey]
        ?? new Map<string, AppServerThreadEntry>();
      retainedLiveEntriesRef.current[threadKey] = retainedLiveEntryStore;
      const entryId = entry.id;
      if (retainedLiveEntryStore.get(entryId) === entry) {
        return;
      }
      retainedLiveEntryStore.set(entryId, entry);
      const nextLiveTranscriptVersion =
        (liveTranscriptVersionsRef.current.get(threadKey) ?? 0) + 1;
      liveTranscriptVersionsRef.current.set(threadKey, nextLiveTranscriptVersion);
      let itemVersions = liveItemVersionsRef.current.get(threadKey);
      if (!itemVersions) {
        itemVersions = new Map();
        liveItemVersionsRef.current.set(threadKey, itemVersions);
      }
      itemVersions.set(entryId, nextLiveTranscriptVersion);
      if (entry.type === "activity") {
        for (const detail of entry.details) {
          itemVersions.set(detail.id, nextLiveTranscriptVersion);
        }
      }

      updateSession(threadKey, (current) => ({
        ...current,
        expectOwnUpdate: true,
        interacted: true,
        lastTouchedAt: Date.now(),
        retainedLiveEntryCount: retainedLiveEntryStore.size,
        retainedLiveEntryVersion: current.retainedLiveEntryVersion + 1,
      }));
    },
    [threadKey, updateSession]
  );

  const setPendingStatusText = useCallback(
    (
      status?: string,
      options?: {
        expectedTurnId?: string;
        preserveActiveTurn?: boolean;
        restoreActiveTurnStatus?: boolean;
      },
    ): void => {
      if (!threadKey) {
        return;
      }

      updateSession(threadKey, (current) => {
        if (options?.expectedTurnId !== undefined && current.activeTurnId !== options.expectedTurnId) {
          return current;
        }
        const activeTurnStatus = current.activeTurnId
          ? current.pendingUserInput
            ? "Waiting for input"
            : current.pendingMcpInteraction
              ? "Waiting for MCP approval"
              : current.pendingRequest
                ? "Waiting for approval"
                : "Thinking"
          : undefined;
        const nextStatus = options?.restoreActiveTurnStatus
          ? activeTurnStatus
          : options?.preserveActiveTurn && status === undefined && current.activeTurnId
            ? activeTurnStatus
            : status;
        return {
          ...current,
          lastTouchedAt: Date.now(),
          pendingStatusText: nextStatus,
        };
      });
    },
    [threadKey, updateSession]
  );

  const setActiveTurnId = useCallback(
    (
      turnId?: string,
      options?: { expectedTurnId?: string; onlyIfUnconfirmed?: boolean; clearPendingStatus?: boolean },
    ): void => {
      if (!threadKey) {
        return;
      }

      recordObservedLiveTurn(observedLiveTurnIdsRef.current, threadKey, turnId);

      updateSession(threadKey, (current) => {
        // Check inside the updater: a terminal event queued in this same React
        // batch must record its turn before we consider the startup response.
        if (turnId && consumedOptimisticActiveTurnKeysRef.current.has(`${threadKey}:${turnId}`)) {
          return current;
        }
        if (turnId === undefined) {
          if (options?.expectedTurnId !== undefined && current.activeTurnId !== options.expectedTurnId) {
            return current;
          }
          if (options?.onlyIfUnconfirmed && current.confirmedActiveTurnId !== undefined) {
            return current;
          }
        }

        return {
          ...current,
          activeTurnId: turnId,
          activeTurnStartedAt: turnId ? Date.now() : undefined,
          confirmedActiveTurnId:
            turnId && current.confirmedActiveTurnId === turnId
              ? current.confirmedActiveTurnId
              : undefined,
          activeTurnStartedSequence: turnId
            ? current.activeTurnStartedSequence?.turnId === turnId
              ? current.activeTurnStartedSequence
              : { turnId, sequence: current.nextLiveEntrySequence }
            : current.activeTurnStartedSequence,
          expectOwnUpdate: Boolean(turnId) || current.expectOwnUpdate,
          interacted: Boolean(turnId) || current.interacted,
          lastTouchedAt: Date.now(),
          ...(turnId === undefined && options?.clearPendingStatus ? { pendingStatusText: undefined } : {}),
          recentlyCompletedTurnUsage: undefined,
        };
      });
    },
    [threadKey, updateSession]
  );

  const clearPendingRequest = useCallback(
    (requestId: string, nextStatus?: string): void => {
      if (!threadKey) {
        return;
      }

      // The owner acknowledged the response. A peer without event
      // subscriptions may never send serverRequest/resolved, so fence reads
      // that started before this acknowledgment here as well.
      recordRequestResolution(threadKey, { requestId });
      updateSession(threadKey, (current) => ({
        ...current,
        lastTouchedAt: Date.now(),
        pendingRequest:
          current.pendingRequest?.params.requestId === requestId
            ? undefined
            : current.pendingRequest,
        pendingMcpInteraction:
          current.pendingMcpInteraction?.requestId === requestId
            ? undefined
            : current.pendingMcpInteraction,
        pendingUserInput:
          current.pendingUserInput?.requestId === requestId
            ? undefined
            : current.pendingUserInput,
        pendingStatusText:
          current.pendingRequest?.params.requestId === requestId
          || current.pendingMcpInteraction?.requestId === requestId
          || current.pendingUserInput?.requestId === requestId
            ? nextStatus
            : current.pendingStatusText,
      }));
    },
    [recordRequestResolution, threadKey, updateSession]
  );

  const updatePendingUserInput = useCallback(
    (
      requestId: string,
      updater: (state: PendingQuestionnaireState) => PendingQuestionnaireState
    ): void => {
      if (!threadKey) {
        return;
      }

      updateSession(threadKey, (current) => {
        if (current.pendingUserInput?.requestId !== requestId) {
          return current;
        }

        return {
          ...current,
          lastTouchedAt: Date.now(),
          pendingUserInput: updater(current.pendingUserInput),
        };
      });
    },
    [threadKey, updateSession]
  );

  const updatePendingMcpInteraction = useCallback(
    (
      requestId: string,
      updater: (state: PendingMcpInteractionState) => PendingMcpInteractionState
    ): void => {
      if (!threadKey) {
        return;
      }

      updateSession(threadKey, (current) => {
        if (current.pendingMcpInteraction?.requestId !== requestId) {
          return current;
        }

        return {
          ...current,
          lastTouchedAt: Date.now(),
          pendingMcpInteraction: updater(current.pendingMcpInteraction),
        };
      });
    },
    [threadKey, updateSession]
  );

  const setViewport = useCallback(
    (viewport?: ThreadViewportState): void => {
      if (!threadKey) {
        return;
      }

      updateSession(threadKey, (current) => {
        const nextViewport =
          viewport &&
          Number.isFinite(viewport.scrollTop) &&
          Number.isFinite(viewport.distanceFromBottom)
            ? {
                ...(viewport.row ? { row: viewport.row } : {}),
                distanceFromBottom: Math.max(0, viewport.distanceFromBottom),
                isGluedToBottom: viewport.isGluedToBottom,
                scrollTop: Math.max(0, viewport.scrollTop),
              }
            : undefined;

        if (
          current.viewport?.row?.key === nextViewport?.row?.key &&
          current.viewport?.row?.within === nextViewport?.row?.within &&
          current.viewport?.scrollTop === nextViewport?.scrollTop &&
          current.viewport?.distanceFromBottom === nextViewport?.distanceFromBottom &&
          current.viewport?.isGluedToBottom === nextViewport?.isGluedToBottom
        ) {
          return current;
        }

        return {
          ...current,
          lastTouchedAt: Date.now(),
          viewport: nextViewport,
        };
      });
    },
    [threadKey, updateSession]
  );

  const setExpandedTranscriptWorkPhaseGroupIds = useCallback(
    (groupIds: string[]): void => {
      if (!threadKey) {
        return;
      }

      const nextGroupIds = [...new Set(groupIds.filter(Boolean))];
      updateSession(threadKey, (current) => {
        const currentGroupIds = current.expandedTranscriptWorkPhaseGroupIds ?? [];
        if (
          currentGroupIds.length === nextGroupIds.length
          && currentGroupIds.every(
            (groupId, index) => groupId === nextGroupIds[index]
          )
        ) {
          return current;
        }

        return {
          ...current,
          expandedTranscriptWorkPhaseGroupIds: nextGroupIds,
          lastTouchedAt: Date.now(),
        };
      });
    },
    [threadKey, updateSession]
  );

  const setExpandedTranscriptActivityIds = useCallback(
    (activityIds: string[]): void => {
      if (!threadKey) {
        return;
      }

      const nextActivityIds = [...new Set(activityIds.filter(Boolean))];
      updateSession(threadKey, (current) => {
        const currentActivityIds = current.expandedTranscriptActivityIds ?? [];
        if (
          currentActivityIds.length === nextActivityIds.length
          && currentActivityIds.every(
            (activityId, index) => activityId === nextActivityIds[index]
          )
        ) {
          return current;
        }

        return {
          ...current,
          expandedTranscriptActivityIds: nextActivityIds,
          lastTouchedAt: Date.now(),
        };
      });
    },
    [threadKey, updateSession]
  );

  const setRenderedTranscriptEntryLimit = useCallback(
    (limit: number): void => {
      if (!threadKey || !Number.isFinite(limit)) {
        return;
      }

      const nextLimit = Math.max(1, Math.floor(limit));
      updateSession(threadKey, (current) => {
        if (current.renderedTranscriptEntryLimit === nextLimit) {
          return current;
        }

        return {
          ...current,
          lastTouchedAt: Date.now(),
          renderedTranscriptEntryLimit: nextLimit,
        };
      });
    },
    [threadKey, updateSession]
  );

  const selectedRetainedLiveEntryVersion =
    selectedSession?.retainedLiveEntryVersion;
  const selectedLaunchpadMessageCandidate =
    threadKey && launchpadMessageCandidateRef.current?.threadKey === threadKey
      ? launchpadMessageCandidateRef.current.candidate
      : undefined;
  const selectedReconciledLaunchpadMessageId = threadKey
    ? reconciledLaunchpadMessageIdsRef.current[threadKey]
    : undefined;
  const selectedRetainedLiveEntries = useMemo(() => {
    if (!threadKey || selectedRetainedLiveEntryVersion === undefined) {
      return [];
    }
    return [...(retainedLiveEntriesRef.current[threadKey]?.values() ?? [])];
  }, [selectedRetainedLiveEntryVersion, threadKey]);
  const visibleLocalOptimisticEntries = useMemo(
    () => pruneOptimisticEntries(
      selectedSession?.optimisticEntries ?? [],
      selectedSession?.response,
      selectedReconciledLaunchpadMessageId,
      selectedLaunchpadMessageCandidate,
      {
        seenAfterCapture: liveRowsSeenAfterCapture(
          threadKey ? liveItemVersionsRef.current.get(threadKey) : undefined,
          selectedSession?.liveCaptureVersion,
        ),
        activeTurnId: selectedSession?.activeTurnId,
      },
    ),
    [
      selectedSession?.activeTurnId,
      selectedSession?.liveCaptureVersion,
      selectedSession?.optimisticEntries,
      selectedSession?.response,
      selectedLaunchpadMessageCandidate,
      selectedReconciledLaunchpadMessageId,
      threadKey,
    ],
  );
  const visibleOptimisticEntries = useMemo(
    () => selectedRetainedLiveEntries.length > 0
      ? [...visibleLocalOptimisticEntries, ...selectedRetainedLiveEntries]
      : visibleLocalOptimisticEntries,
    [
      selectedRetainedLiveEntries,
      visibleLocalOptimisticEntries,
    ],
  );

  const selectedHistoryIndex = threadKey
    ? loadedHistoryIndexesRef.current[threadKey]
    : undefined;
  const response = useMemo(
    () => combineTranscriptResponse({
      history: selectedSession?.loadedHistory,
      index: selectedHistoryIndex,
      response: selectedSession?.response,
    }),
    [
      selectedHistoryIndex,
      selectedSession?.loadedHistory,
      selectedSession?.response,
    ],
  );

  const mergedTailEntries = useMemo(
    () => mergeTranscriptEntries(
      selectedSession?.response?.replay.entries ?? [],
      visibleOptimisticEntries,
    ),
    [selectedSession?.response?.replay.entries, visibleOptimisticEntries],
  );
  const visibleLaunchpadMessageCandidate = useMemo(
    () => selectedLaunchpadMessageCandidate
      && visibleLocalOptimisticEntries.some(
        (entry) => entry.id === selectedLaunchpadMessageCandidate.entry.id,
      )
      ? selectedLaunchpadMessageCandidate
      : undefined,
    [selectedLaunchpadMessageCandidate, visibleLocalOptimisticEntries],
  );
  const selectedResponseEntries = selectedSession?.response?.replay.entries;
  const selectedResponseMessages = selectedSession?.response?.replay.messages;
  const authoritativeLaunchpadMessageExists = useMemo(
    () => Boolean(
      visibleLaunchpadMessageCandidate
      && selectedResponseEntries
      && selectedResponseMessages
      && hasAuthoritativeLaunchpadMessageProjection({
        candidate: visibleLaunchpadMessageCandidate,
        entries: selectedResponseEntries,
        messages: selectedResponseMessages,
        reconciledMessageId: selectedReconciledLaunchpadMessageId,
      })
    ),
    [
      selectedReconciledLaunchpadMessageId,
      selectedResponseEntries,
      selectedResponseMessages,
      visibleLaunchpadMessageCandidate,
    ],
  );
  const visibleOptimisticMessageEntries = useMemo(() => {
    return visibleOptimisticEntries.filter(
      (entry): entry is AppServerThreadMessageEntry =>
        entry.type === "message"
        && !(
          authoritativeLaunchpadMessageExists
          && entry.id === selectedLaunchpadMessageCandidate?.entry.id
        )
    );
  }, [
    authoritativeLaunchpadMessageExists,
    selectedLaunchpadMessageCandidate,
    visibleOptimisticEntries,
  ]);
  const reconciledTailEntries = useMemo(
    () => reconcileCompletedTurnUsageEntries({
      activeTurnId: selectedSession?.activeTurnId,
      entries: mergedTailEntries,
      lines: selectedSession?.response?.pricing?.lines,
    }),
    [
      mergedTailEntries,
      selectedSession?.activeTurnId,
      selectedSession?.response?.pricing?.lines,
    ],
  );
  const mergedTailMessages = useMemo(
    () => mergeTranscriptMessages(
      selectedSession?.response?.replay.messages ?? [],
      visibleOptimisticMessageEntries.map(({ type: _type, ...message }) => message),
    ),
    [selectedSession?.response?.replay.messages, visibleOptimisticMessageEntries],
  );
  const reviewPresentation = useMemo(
    () => createTranscriptReviewPresentation({
      history: selectedSession?.loadedHistory,
      index: selectedHistoryIndex,
      tailEntries: reconciledTailEntries,
      tailMessages: mergedTailMessages,
    }),
    [
      mergedTailMessages,
      reconciledTailEntries,
      selectedHistoryIndex,
      selectedSession?.loadedHistory,
    ],
  );

  const retainTailUsage = useCallback((entries: AppServerThreadActivityEntry[]) => {
    if (threadKey) tailUsageDisplayRef.current = { threadKey, revision: selectedSession?.response?.display?.revision, entries };
  }, [threadKey, selectedSession?.response?.display?.revision]);
  const tailDisplayEntries = useThreadUsageDisplay({
    desktopApi, thread, entries: reviewPresentation.tailEntries, response: selectedSession?.response,
    suspended: suspended || !!selectedSession?.response?.replay.pagination.window,
    onResolved: retainTailUsage,
  });
  // Locate live optimistic entries in the bounded warm `tailDisplayEntries` by
  // object identity once per structural change so streaming delta overlays patch
  // only the active tail row(s) before `combineTranscriptEntries`, keeping
  // `loadedHistory` lazy (unmaterialized) and preserving `displaySegments`.
  const liveOverlayIndex = useMemo(() => {
    if (tailDisplayEntries.length === 0) {
      return undefined;
    }
    const optimisticRefs = new Set<AppServerThreadEntry>(visibleOptimisticEntries);
    let hasOverlayTarget = false;
    for (const entry of visibleOptimisticEntries) {
      if (entry.type === "activity" || entry.type === "reasoning") {
        hasOverlayTarget = true;
        break;
      }
    }
    const entryIndexById = new Map<string, number>();
    const activityIndexByDetailId = new Map<string, number>();
    const indexActivityDetails = (
      entry: AppServerThreadActivityEntry,
      index: number,
    ): void => {
      for (const detail of entry.details) {
        if (!activityIndexByDetailId.has(detail.id)) {
          activityIndexByDetailId.set(detail.id, index);
        }
        if (detail.command !== undefined) {
          const parentId = commandActionParentId(detail);
          if (parentId !== detail.id && !activityIndexByDetailId.has(parentId)) {
            activityIndexByDetailId.set(parentId, index);
          }
        }
      }
    };
    for (let index = tailDisplayEntries.length - 1; index >= 0; index -= 1) {
      const entry = tailDisplayEntries[index]!;
      const isOptimistic = hasOverlayTarget && optimisticRefs.has(entry);
      if (entry.type === "activity") {
        if (isOptimistic) {
          if (!entryIndexById.has(entry.id)) {
            entryIndexById.set(entry.id, index);
          }
          indexActivityDetails(entry, index);
        } else if (entry.status === "in_progress"
          || (entry.status === "failed" && entry.details.some((detail) => detail.status === "in_progress"))) {
          indexActivityDetails(entry, index);
        }
      } else if (isOptimistic && entry.type === "reasoning") {
        if (!entryIndexById.has(entry.id)) {
          entryIndexById.set(entry.id, index);
        }
      }
    }
    if (entryIndexById.size === 0 && activityIndexByDetailId.size === 0) {
      return undefined;
    }
    return { entryIndexById, activityIndexByDetailId };
  }, [tailDisplayEntries, visibleOptimisticEntries]);

  const overlaidTailDisplayEntries = useMemo(() => {
    const pendingCommandOutputs = selectedSession?.pendingCommandOutputs;
    const pendingFileChangeEntries = selectedSession?.pendingFileChangeEntries;
    const pendingReasoningEntries = selectedSession?.pendingReasoningEntries;
    if (
      (!pendingCommandOutputs || pendingCommandOutputs.size === 0)
      && (!pendingFileChangeEntries || pendingFileChangeEntries.size === 0)
      && (!pendingReasoningEntries || pendingReasoningEntries.size === 0)
    ) {
      return tailDisplayEntries;
    }
    if (!liveOverlayIndex) {
      return tailDisplayEntries;
    }
    let patched: AppServerThreadEntry[] | undefined;
    let firstChanged = tailDisplayEntries.length;
    const ensurePatched = (index: number) => {
      firstChanged = Math.min(firstChanged, index);
      if (!patched) {
        patched = tailDisplayEntries.slice();
      }
      return patched;
    };
    if (pendingCommandOutputs && pendingCommandOutputs.size > 0) {
      const outputsByEntryIndex = new Map<number, Map<string, string>>();
      for (const [itemId, delta] of pendingCommandOutputs) {
        const entryIndex = liveOverlayIndex.activityIndexByDetailId.get(itemId);
        if (entryIndex === undefined) {
          continue;
        }
        let bucket = outputsByEntryIndex.get(entryIndex);
        if (!bucket) {
          bucket = new Map();
          outputsByEntryIndex.set(entryIndex, bucket);
        }
        bucket.set(itemId, delta);
      }
      for (const [entryIndex, itemDeltas] of outputsByEntryIndex) {
        const existing = (patched ?? tailDisplayEntries)[entryIndex];
        if (existing?.type !== "activity") {
          continue;
        }
        const updated = appendCommandOutputDeltas(existing, itemDeltas);
        if (updated !== existing) {
          ensurePatched(entryIndex)[entryIndex] = updated;
        }
      }
    }
    if (pendingFileChangeEntries && pendingFileChangeEntries.size > 0) {
      for (const [entryId, pendingEntry] of pendingFileChangeEntries) {
        const entryIndex = liveOverlayIndex.entryIndexById.get(entryId);
        if (entryIndex === undefined) {
          continue;
        }
        ensurePatched(entryIndex)[entryIndex] = pendingEntry;
      }
    }
    if (pendingReasoningEntries && pendingReasoningEntries.size > 0) {
      for (const [itemId, pendingEntry] of pendingReasoningEntries) {
        const entryIndex = liveOverlayIndex.entryIndexById.get(itemId);
        if (entryIndex === undefined) {
          continue;
        }
        ensurePatched(entryIndex)[entryIndex] = pendingEntry;
      }
    }
    return patched ? recordTranscriptPrefix(tailDisplayEntries, patched, firstChanged) : tailDisplayEntries;
  }, [
    liveOverlayIndex,
    selectedSession?.pendingCommandOutputs,
    selectedSession?.pendingFileChangeEntries,
    selectedSession?.pendingReasoningEntries,
    tailDisplayEntries,
  ]);

  const replayResponse = selectedSession?.response;
  const projectedTailDisplayEntries = useMemo(() => (
    replayResponse?.backend.startsWith("acp:")
      ? projectOpaqueLiveToolReplay(overlaidTailDisplayEntries, getReplayActivityIndex(replayResponse.replay.entries).byDetailId)
      : overlaidTailDisplayEntries
  ), [overlaidTailDisplayEntries, replayResponse]);

  const entries = useMemo(
    () =>
      combineTranscriptEntries(
        selectedSession?.loadedHistory,
        selectedHistoryIndex,
        projectedTailDisplayEntries,
        reviewPresentation,
        selectedRetainedLiveEntries,
      ),
    [
      projectedTailDisplayEntries,
      reviewPresentation,
      selectedHistoryIndex,
      selectedSession?.loadedHistory,
      selectedRetainedLiveEntries,
    ]
  );

  const messages = useMemo(
    () =>
      combineTranscriptMessages(
        selectedSession?.loadedHistory,
        selectedHistoryIndex,
        reviewPresentation.tailMessages,
        reviewPresentation,
      ),
    [
      reviewPresentation,
      selectedHistoryIndex,
      selectedSession?.loadedHistory,
    ]
  );

  // Only Codex background terminals outlive a turn, and its list names all
  // of them. Live items that list omits are done, whether or not this window
  // saw their item/completed; otherwise a missed completion reports a
  // command "still running" forever while Actions lists nothing.
  const pruneLiveToolItems = useCallback(
    (listedThreadKey: string, itemIds: ReadonlySet<string>) => {
      const currentItems = liveToolItemsRef.current[listedThreadKey];
      if (!currentItems) {
        return;
      }
      const nextItems = Object.fromEntries(
        Object.entries(currentItems).filter(([itemId]) => itemIds.has(itemId)),
      );
      if (Object.keys(nextItems).length === Object.keys(currentItems).length) {
        return;
      }
      const next = { ...liveToolItemsRef.current };
      if (Object.keys(nextItems).length > 0) {
        next[listedThreadKey] = nextItems;
      } else {
        delete next[listedThreadKey];
      }
      liveToolItemsRef.current = next;
      setLiveToolItemsByThread(next);
    },
    [],
  );

  const background = useCodexBackgroundTerminals({
    desktopApi, thread, suspended,
    retainedRemoteThreadKeys: params.retainedRemoteThreads === undefined ? undefined : retainedRemoteKeys,
    onAuthoritativeList: pruneLiveToolItems,
  });

  // A command that outlives its turn (a dev server, a watcher) is not the
  // agent thinking. Counting it as Thinking kept an Attention scanner lit
  // and held the turn's review promotion until the command exited, which
  // for a dev server can be hours. Navigation marks these threads
  // separately; quit protection reads the main-process registry instead.
  // The background list refreshes every 5s while a command runs and
  // replaces byThread each time. Keying the record on the thread set, not
  // on that identity, keeps every memoized sidebar row from re-rendering
  // on each refresh.
  const agentCommandThreadKeyList = [
    ...new Set([...Object.keys(background.byThread), ...Object.keys(liveToolItemsByThread)]),
  ].sort().join("\n");
  const agentCommandThreadKeys = useMemo(
    () =>
      Object.fromEntries(
        (agentCommandThreadKeyList ? agentCommandThreadKeyList.split("\n") : [])
          .map((sessionThreadKey) => [sessionThreadKey, true] as const),
      ),
    [agentCommandThreadKeyList]
  );
  // A waiting request outranks the hold; the hold outranks plain Thinking.
  const safetyReviewStatus = selectedSession
    ? safetyReviewStatusText(selectedSession)
    : undefined;
  const autoCompaction = selectedSession?.autoCompaction;
  const compactingContext = isAutoCompactionActive(autoCompaction)
    && autoCompaction?.turnId !== undefined
    && autoCompaction.turnId === selectedSession?.activeTurnId;
  const pendingStatusText =
    selectedSession?.pendingStatusText &&
    selectedSession.pendingStatusText !== "Thinking"
      ? selectedSession.pendingStatusText
      : safetyReviewStatus
        ? safetyReviewStatus
      : compactingContext
        ? "Compacting context"
      : selectedSession?.transientMessage
        ? undefined
        : selectedSession?.pendingStatusText ??
          (selectedSession?.pendingReviewSubmissions
            ? "Reviewing"
            : selectedSession?.activeTurnId || selectedSession?.backendReportedActive
              ? "Thinking"
              : undefined);
  const selectedThreadThinking = Boolean(
    selectedSession && hasThinkingState(selectedSession),
  );
  // The list read names the command. Live tool items cover the window
  // before that read lands and backends without the list API. A command
  // inside a live turn is that turn's work, not one that outlived it, so
  // the status waits for the turn to end. pendingStatusText alone cannot
  // gate it: streamed assistant text clears that mid-turn.
  const liveAgentCommandCount = selectedThreadThinking
    ? 0
    : Math.max(
      background.terminals.length,
      threadKey ? Object.keys(liveToolItemsByThread[threadKey] ?? {}).length : 0,
    );
  const singleAgentCommand =
    liveAgentCommandCount === 1 && background.terminals.length === 1
      ? background.terminals[0].command
      : undefined;
  const agentCommandsStatus = useMemo<AgentCommandsStatus | undefined>(
    () => liveAgentCommandCount > 0
      ? { count: liveAgentCommandCount, command: singleAgentCommand }
      : undefined,
    [liveAgentCommandCount, singleAgentCommand]
  );
  // A surviving command (for example a dev server) remains visible and
  // tracked for shutdown, but does not occupy Codex's turn slot. Making it
  // busy here would queue every new message until that command exits.
  const threadBusy = selectedThreadThinking;
  const transientMessages = useMemo(
    () => [
      ...(selectedSession?.settledTransientMessages ?? []),
      ...(selectedSession?.transientMessage
        ? [selectedSession.transientMessage]
        : []),
    ],
    [
      selectedSession?.settledTransientMessages,
      selectedSession?.transientMessage,
    ],
  );

  const failedRead = selectedSession?.failedRead;
  const retryableRead = useRef<FailedTranscriptRead | undefined>(undefined);
  useLayoutEffect(() => {
    if (!failedRead || suspended || !desktopApi?.readThread) return;
    retryableRead.current = failedRead;
    return () => { retryableRead.current = undefined; };
  }, [desktopApi?.readThread, failedRead, suspended]);
  const readFailure: TranscriptReadFailure | undefined = failedRead && {
    diagnostic: failedRead.diagnostic,
    message: failedRead.message,
    retry: !failedRead.action || suspended || !desktopApi?.readThread ? undefined : async () => {
      // The same error message can recur after a different request. Only
      // the matching failure can be retried, once, on the same selection.
      if (!thread || !threadKey || selectedThreadKeyRef.current !== threadKey
        || retryableRead.current !== failedRead || sessionCache.get(threadKey)?.failedRead !== failedRead) return;
      if (failedRead.action === "older") return loadOlder();
      return loadLatest(thread, failedRead.action === "details", failedRead.action === "restart");
    },
  };

  return {
    activeTurnConfirmed: Boolean(
      selectedSession?.activeTurnId
      && selectedSession.confirmedActiveTurnId === selectedSession.activeTurnId
    ),
    activeTurnId: selectedSession?.activeTurnId,
    activeTurnStartedAt: selectedSession?.activeTurnStartedAt,
    addOptimisticUserMessage,
    addOptimisticReviewEntry,
    beginReviewSubmission,
    bindOptimisticReviewEntryToTurn,
    bindOptimisticUserMessageToTurn,
    clearPendingRequest,
    entries,
    error: failedRead?.diagnostic,
    readFailure,
    initialLoadDurationMs: selectedSession?.initialLoadDurationMs,
    loading: selectedSession?.loading ?? false,
    loadingMore: selectedSession?.loadingMore ?? false,
    loadOlder,
    reload,
    loadDetails,
    prefetch,
    messages,
    autoCompaction,
    turnRecovery: selectedSession?.turnRecovery,
    contextWindow: selectedSession?.contextWindow,
    pendingAssistantMessage: selectedSession?.pendingAssistantMessage,
    pendingMcpInteraction: selectedSession?.pendingMcpInteraction,
    pendingRequest: selectedSession?.pendingRequest,
    pendingUserInput: selectedSession?.pendingUserInput,
    pendingStatusText,
    transientMessage: selectedSession?.transientMessage,
    transientMessages,
    runningTurnUsageText: selectedSession?.activeTurnId
      ? runningTurnUsageTextFromEntry(selectedSession.pendingUsageByTurn?.get(selectedSession.activeTurnId)?.entry)
      : undefined,
    approvalRequestThreadKeys,
    inputRequestThreadKeys,
    removeOptimisticMessage,
    response,
    setActiveTurnId,
    setExpandedTranscriptWorkPhaseGroupIds,
    upsertLiveTranscriptEntry,
    updatePendingUserInput,
    updatePendingMcpInteraction,
    setPendingStatusText,
    setExpandedTranscriptActivityIds,
    setRenderedTranscriptEntryLimit,
    threadBusy,
    thinkingThreadKeys,
    agentCommandThreadKeys,
    agentCommandsStatus,
    backgroundTerminals: background.terminals,
    backgroundTerminalsError: background.error,
    stoppingBackgroundTerminal: background.stopping,
    stopBackgroundTerminal: background.stop,
    setViewport,
    viewport: selectedSession?.viewport,
    expandedTranscriptActivityIds:
      selectedSession?.expandedTranscriptActivityIds
      ?? EMPTY_EXPANDED_TRANSCRIPT_ACTIVITY_IDS,
    expandedTranscriptWorkPhaseGroupIds:
      selectedSession?.expandedTranscriptWorkPhaseGroupIds
      ?? EMPTY_EXPANDED_TRANSCRIPT_WORK_PHASE_GROUP_IDS,
    renderedTranscriptEntryLimit: selectedSession?.renderedTranscriptEntryLimit,
  };
}
