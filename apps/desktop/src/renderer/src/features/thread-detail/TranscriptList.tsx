import { transcriptCommit, transcriptRecording } from "../../lib/transcript-metrics";
import type { VisibleTranscriptPagination } from "./useTranscriptWindow";
import { TranscriptResourceProvider } from "../resources/transcript-resource-context";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  AppServerBackendKind,
  AppServerPendingRequestNotification,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadImagePart,
  AppServerThreadMessageEntry,
  AppServerThreadPlanEntry,
  AppServerTransientThreadMessageEntry,
  AppServerSkillSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  DesktopApplicationsSnapshot,
  MarkdownFileViewerContext,
} from "@pwragent/shared/contracts/settings";
import type { PendingRequestAction } from "@pwragent/shared/pending-request-response";
import type {
  NavigationThreadSummary,
  ThreadLaunchedThread,
  ThreadMessagingBindingTransition,
  ThreadPermissionTransition,
  ThreadQuestionnaireActivity,
  ThreadRewindRecord,
  ThreadTurnFailure,
  ThreadSubAgentSummary,
} from "@pwragent/shared/contracts/navigation";
import type { ForgeApprovalRememberOptionId } from "@pwragent/shared/contracts/forge-agent-tools";
import type {
  ThreadTodo,
  ThreadTodoMergeMethod,
} from "@pwragent/shared/contracts/thread-todos";
import {
  appendTranscriptSnapshot,
  isRecordedTranscriptAppend,
  replaceTranscriptTail,
} from "../../lib/transcript-append";
import { isTranscriptAppend, isTranscriptTailRevision } from "../../lib/segmented-transcript";
import { projectTranscriptAppend, type TranscriptProjection } from "./transcript-projection";
import { anchorTurnUsageEntries, turnUsageEntryTurnId } from "@pwragent/shared/thread-usage-display";
import {
  buildPendingRequestActions,
  buildPendingRequestApprovalContext,
  pendingRequestNeedsTranscriptEntries,
} from "@pwragent/shared/pending-request-response";
import { codexAsyncQuestionItemId, parseCodexAsyncQuestionReply } from "@pwragent/shared/codex-async-questions";
import { TranscriptPrContextProvider } from "../pr-status/transcript-pr-context";
import { injectMessagingBindingTransitions } from "./messaging-binding-transition-entries";
import { injectPermissionTransitions } from "./permission-transition-entries";
import { injectQuestionnaireActivities } from "./questionnaire-activity-entries";
import {
  injectPreparedLaunchedThreads,
  isLaunchedTodoEntry,
  launchedTodoIdFromEntry,
  prepareLaunchedThreadEntries,
} from "./launched-todo-entries";
import { useEventCallback } from "../../lib/useEventCallback";
import { useThreadLinks } from "../../lib/thread-links";
import { TranscriptLaunchedTodo } from "./TranscriptLaunchedTodo";
import {
  injectRewindMarkers,
  isRewindMarkerEntry,
  REWIND_MARKER_ENTRY_PREFIX,
  undoableRewindId,
} from "./rewind-marker-entries";
import { TranscriptRewindMarker } from "./TranscriptRewindMarker";
import type { TurnForkControl } from "./thread-fork-from-turn";
import {
  canNestedAncestorScrollUp,
  INITIAL_REMOTE_TOP_BUMP_STATE,
  REMOTE_TOP_BUMP_ARM_WINDOW_MS,
  REMOTE_TOP_BUMP_EDGE_PX,
  stepRemoteTopBumpWheel,
  type RemoteTopBumpState,
} from "./remote-top-bump";
import {
  resolveSyntheticWindowStartAt,
  type SyntheticTranscriptWindowOptions,
} from "./synthetic-transcript-entries";
import { injectTurnFailures } from "./turn-failure-entries";
import {
  buildWorkPhaseGroupToggleDescriptors,
  isWorkPhaseGroupExpanded,
  toggleWorkPhaseGroupKey,
  workPhaseGroupToggleKey,
  workPhaseGroupLegacyToggleKey,
  type WorkPhaseGroupToggleDescriptor,
} from "./work-phase-group-expansion";
import { capAtTurnAnswer } from "./turn-answer-placement";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import type { DesktopApi } from "../../lib/desktop-api";
import {
  pendingEntryLinkSource,
  transcriptEntryLinkSource,
  useThreadLinkLocalInstanceId,
  type ThreadLinkSource,
} from "../../lib/thread-links";
import {
  isSidebarResizing,
  subscribeSidebarResizing,
} from "../../lib/sidebar-resize-signal";
import { ScheduledReturn } from "./ScheduledReturn";
import { ThinkingScanner } from "./ThinkingScanner";
import { agentCommandPreview } from "./BackgroundTerminalsView";
import type { AgentCommandsStatus, ThreadViewportState } from "../../lib/useThreadSessionState";
import { PendingApprovalCard } from "./PendingApprovalCard";
import {
  type PlanFeedbackDraft,
  type PlanFeedbackDrafts,
  type TranscriptPlanReviewHandlers,
} from "./plan-review";
import { usePlanReviews } from "./usePlanReviews";
import { PendingQuestionnaire } from "./PendingQuestionnaire";
import { TranscriptQuotePopover } from "./TranscriptQuotePopover";
import { useQuoteTargetForThread } from "../composer/composer-quote-targets";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { PendingMcpInteraction } from "./PendingMcpInteraction";
import { McpAppThread } from "./TranscriptMcpApp";
import { TranscriptActivity } from "./TranscriptActivity";
import { TranscriptMessage } from "./TranscriptMessage";
import { TranscriptPlan } from "./TranscriptPlan";
import { TranscriptReasoning } from "./TranscriptReasoning";
import { TranscriptReview } from "./TranscriptReview";
import { TranscriptTurnOutputFiles } from "./ThreadOutputFiles";
import type { ChangesRevealSection } from "./context-panels/context-tab";
import { TranscriptTurnArtifacts } from "./TranscriptTurnArtifacts";
import { TranscriptWorkPhaseGroup } from "./TranscriptWorkPhaseGroup";
import { ViewerQuestionDrafts } from "./AsyncQuestionCard";
import type { AsyncQuestionDraft } from "./async-question-drafts";
import type { TranscriptWindowRow } from "./transcript-window-navigation";
import { TranscriptVirtualRows } from "./TranscriptVirtualRows";
import { TranscriptTurnOutline } from "./TranscriptTurnOutline";
import { TranscriptNewLinePill } from "./TranscriptNewLinePill";
import { mountedRowOffset, readReadingPosition, TURN_LANDING_INSET_PX } from "./turn-outline-dom";
import { isEditableTarget } from "../../lib/keyboard-accel";
import { keydownMatchesAction } from "../../lib/keybindings-store";
import { threadHotkeyFocusContext } from "../navigation/thread-action-hotkeys";
import {
  finalizeTurnOutline,
  scanTurnOutline,
  selectCurrentTurn,
  stabilizeTurnOutline,
  stepTurnIndex,
  TURN_OUTLINE_MIN_TURNS,
  type TurnOutlineItem,
  type TurnOutlineScan,
} from "./turn-outline";
import { scanUnreadBoundary, type UnreadBoundaryScan } from "./unread-boundary";
import { useUnreadVisitWatermark } from "./useUnreadVisitWatermark";
import { transcriptWindowIn } from "./transcript-window-navigation";
import { createTranscriptReadingAnchor } from "./transcript-reading-anchor";
import {
  installDisclosureAnchor,
  registerTranscriptBottomGlueDetacher,
} from "./transcript-scroll-fit";
import { TranscriptError } from "./TranscriptError";
import type { TranscriptReadFailure } from "../../lib/transcript-read-failure";
import { TranscriptLoadingState } from "./TranscriptLoadingState";
import { formatBackendLabel } from "../../lib/backend-label";
import type { PendingQuestionnaireState } from "@pwragent/shared/questionnaire";
import type { McpApprovalPersistence, PendingMcpInteractionState } from "@pwragent/shared/mcp-elicitation";
import {
  ACTIVE_WORK_GROUP_THRESHOLD_MS,
  asyncQuestionsOfEntry,
  resolveActiveTurnStartedAt,
  selectLivePendingReasoningEntry,
  type TranscriptRenderItem,
} from "./transcript-render-items";
import { readRendererSequence } from "./live-transcript-activity";
import { PendingMessageBody, usePendingMarkdownPreview, usePendingMessagePosition } from "./usePendingMarkdownPreview";

type TranscriptListProps = {
  /**
   * The open thread. PR chips read it, and the "New" line reads its unread
   * watermark when the visit opens it (`useUnreadVisitWatermark`).
   */
  prContextThread?: NavigationThreadSummary;
  /**
   * Rewind controls: the prompts a rewind can target, the stable opener, why
   * the control is unavailable right now, and the confirmation to render
   * under the prompt it is open on.
   */
  rewind?: {
    disabledReason?: string;
    messageIds: Pick<ReadonlySet<string>, "has">;
    openMessageId?: string;
    confirmation?: ReactNode;
    onOpen: (message: AppServerThreadMessageEntry) => void;
  };
  /** The thread's rewinds, each drawn as a marker where its turns were. */
  rewinds?: ThreadRewindRecord[];
  /**
   * Fork from here on answers: the control each answer gets (a stable
   * function of the answer), the answer a fork is being created from, and the
   * stable opener.
   */
  forkFromTurn?: {
    controlFor: (message: AppServerThreadMessageEntry) => TurnForkControl | undefined;
    busyMessageId?: string;
    onFork: (message: AppServerThreadMessageEntry) => void;
  };
  /** Completed handoff to-do cards that launched a thread from this thread. */
  launchedTodos?: readonly ThreadTodo[];
  /** Child threads launched from this thread via agent tools (`handoff_task`, `create_instance_thread`). */
  launchedThreads?: readonly ThreadLaunchedThread[];
  onOpenArtifactsInDetails?: (section: ChangesRevealSection) => void;
  onOpenLaunchedTodoThread?: (todo: ThreadTodo) => void;
  /** Undo for the latest rewind, where its provider kept the removed turns. */
  rewindUndo?: {
    busyId?: string;
    disabledReason?: string;
    onUndo: (rewindId: string) => void;
  };
  activeTurnId?: string;
  activeTurnStartedAt?: number;
  applications?: DesktopApplicationsSnapshot;
  desktopApi?: Pick<
    DesktopApi,
    | "copyText"
    | "copyRichText"
    | "openResourceCheckoutsWindow"
    | "readResourceCheckouts"
    | "openApplication"
    | "openMarkdownFileViewer"
    | "openPath"
    | "readMarkdownFile"
    | "onAgentEvent"
    | "readThread"
    | "openTranscriptPdf"
    | "readTranscriptAudio"
    | "readTranscriptPdf"
    | "renderTranscriptPdfCover"
  > & Partial<Pick<DesktopApi, "readMcpApp" | "callMcpAppTool" | "readAppMetadata" | "approveGuardianDeniedAction" | "normalizeImageForUpload" | "platform" | "openSubAgentTranscriptWindow">>;
  directoryPaths?: string[];
  entries: AppServerThreadEntry[];
  error?: string | TranscriptReadFailure;
  expandedActivityIds?: string[];
  /** Opened group ids, plus `<id>:collapsed` for folded default-open groups. */
  expandedWorkPhaseGroupIds?: string[];
  loading: boolean;
  /**
   * Where a cold open is loading from: the owning machine for a peer's
   * thread. Without it the local backend's name is used.
   */
  loadingSourceLabel?: string;
  /**
   * The thread being loaded. A different thread restarts the cold-open
   * clock, so it never inherits another thread's elapsed time or stall.
   */
  loadingKey?: string;
  /** Re-reads the transcript when a cold open has stalled. */
  onRetryLoad?: () => void | Promise<void>;
  onLoadDetails?: () => Promise<void>;
  loadingMore: boolean;
  linkedTurnId?: string;
  linkedMessageId?: string;
  linkedMessageRequestKey?: number;
  pendingActivityEntry?: AppServerThreadActivityEntry;
  /** MCP status, warning and model-routing rows; one per kind of notice. */
  pendingProtocolActivityEntries?: readonly AppServerThreadActivityEntry[];
  pendingUsageActivityEntry?: AppServerThreadActivityEntry;
  pendingAssistantMessage?: AppServerThreadMessageEntry;
  transientMessage?: AppServerTransientThreadMessageEntry;
  transientMessages?: AppServerTransientThreadMessageEntry[];
  pendingPlanEntry?: AppServerThreadPlanEntry;
  pendingRequest?: AppServerPendingRequestNotification;
  pendingRequestBusy?: boolean;
  /** Why the pending questionnaire cannot carry screenshots, if it cannot. */
  pendingUserInputImagesUnavailableReason?: string;
  pendingMcpInteraction?: PendingMcpInteractionState;
  pendingUserInput?: PendingQuestionnaireState;
  pendingStatusText?: string;
  /**
   * Commands that outlived their turn. Shown in place of the thinking line
   * when no turn is running, with a link to the Actions rail.
   */
  agentCommandsStatus?: AgentCommandsStatus;
  onShowAgentCommands?: () => void;
  /**
   * The live turn belongs to another instance, so the pending line's scanner
   * sweeps in neutral rather than accent — the same vocabulary as the
   * thread row's mark and the Attention readouts: accent holds the app open,
   * a peer's turn does not. The caller owns the gate (see
   * `isThreadRemoteWorkHere`).
   */
  pendingRemoteWork?: boolean;
  /** First entry in the contiguous window when an earlier prompt is pinned. */
  prependAnchorId?: string;
  runningTurnUsageText?: string;
  pagination?: VisibleTranscriptPagination;
  parentThreadId?: string;
  peerCapabilities?: readonly FederationCapability[];
  inspectionOnly?: boolean;
  parentThreadBackend?: AppServerBackendKind;
  permissionTransitions?: ThreadPermissionTransition[];
  messagingBindingTransitions?: ThreadMessagingBindingTransition[];
  questionnaireActivities?: ThreadQuestionnaireActivity[];
  turnFailures?: ThreadTurnFailure[];
  restoredViewport?: ThreadViewportState;
  reglueRequestKey?: number;
  threadId?: string;
  threadLinkSource?: ThreadLinkSource;
  fileViewerContext?: MarkdownFileViewerContext;
  skills?: AppServerSkillSummary[];
  subAgents?: ThreadSubAgentSummary[];
  onExpandedActivityIdsChange?: (activityIds: string[]) => void;
  onOpenImage?: (image: AppServerThreadImagePart) => void;
  /** Sends an answer to a Codex async question; true once the composer took it. */
  onAnswerAsyncQuestions?: (text: string) => Promise<boolean>;
  /** Messages whose async questions the operator dismissed in this window. */
  dismissedAsyncQuestionMessageIds?: ReadonlySet<string>;
  /** Answers the composer took that the transcript may not show yet. */
  sentAsyncQuestionAnswers?: ReadonlyMap<string, string>;
  onAsyncQuestionsDismissedChange?: (messageId: string, dismissed: boolean) => void;
  onExpandedWorkPhaseGroupIdsChange?: (groupIds: string[]) => void;
  onViewportChange?: (viewport?: ThreadViewportState) => void;
  onRespondToPendingRequest?: (action: PendingRequestAction) => Promise<void>;
  /** Approve, Request changes and Save for proposed plans. */
  planReview?: TranscriptPlanReviewHandlers;
  onPendingMcpInteractionChange?: (state: PendingMcpInteractionState) => void;
  onSubmitPendingMcpInteraction?: (
    state: PendingMcpInteractionState,
    action: "accept" | "decline" | "cancel",
    persist?: McpApprovalPersistence,
    remember?: ForgeApprovalRememberOptionId,
    mergeMethod?: ThreadTodoMergeMethod,
    projectGrant?: boolean,
  ) => Promise<void>;
  onPendingUserInputChange?: (state: PendingQuestionnaireState) => void;
  onPendingUserInputUpdate?: (
    requestId: string,
    updater: (state: PendingQuestionnaireState) => PendingQuestionnaireState,
  ) => void;
  onSubmitPendingUserInput?: (state: PendingQuestionnaireState) => Promise<void>;
  /**
   * The thread this transcript shows (`threadSummaryIdentityKey`), whose
   * composer a selection in an answer quotes into. Defaults to
   * `prContextThread`'s.
   */
  quoteThreadKey?: string;
  onLoadOlder: () => Promise<void>;
  onLinkedMessageHandled?: () => void;
  /**
   * Draws the "New" line above the first row after this seen watermark, in
   * place of the one read from `prContextThread`.
   */
  unreadWatermark?: number;
};

type ScrollSnapshot = {
  clientHeight: number;
  distanceFromBottom: number;
  entryCount: number;
  firstMessageId?: string;
  lastMessageId?: string;
  scrollHeight: number;
  scrollTop: number;
  threadId?: string;
};

type SyncScrollStateOptions = {
  keepReadingAnchor?: boolean;
  fromScrollEvent?: boolean;
};

const LEGACY_BOTTOM_THRESHOLD_PX = 24;
const BOTTOM_ROUNDING_PX = 1;
// Frames without a re-pin before an explicit jump stops holding the bottom.
// A running smooth scroll delivers movement every frame until it ends.
// When a browser without `scrollend` checks a jump's landing.
const TURN_JUMP_SETTLE_MS = 700;
const HOLD_QUIET_FRAMES = 2;
const LOAD_OLDER_THRESHOLD_PX = 160;
// Callers that do not need skill links should not invalidate every memoized
// transcript message on an unrelated live-turn render.
const EMPTY_SKILLS: AppServerSkillSummary[] = [];

function isAssistantFinalMessage(entry: AppServerThreadEntry): boolean {
  return (
    entry.type === "message" &&
    entry.role === "assistant" &&
    entry.phase === "final"
  );
}

function entryCreatedAt(entry: AppServerThreadEntry): number | undefined {
  return typeof entry.createdAt === "number" ? entry.createdAt : undefined;
}

function pendingEntriesInEventOrder(
  entries: Array<AppServerThreadEntry | undefined>
): AppServerThreadEntry[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .filter((item): item is { entry: AppServerThreadEntry; index: number } =>
      Boolean(item.entry)
    )
    .sort((left, right) => {
      const leftSequence = readRendererSequence(left.entry);
      const rightSequence = readRendererSequence(right.entry);
      if (
        typeof leftSequence === "number"
        && typeof rightSequence === "number"
        && leftSequence !== rightSequence
      ) {
        return leftSequence - rightSequence;
      }

      const leftCreatedAt = entryCreatedAt(left.entry);
      const rightCreatedAt = entryCreatedAt(right.entry);
      if (
        typeof leftCreatedAt === "number" &&
        typeof rightCreatedAt === "number" &&
        leftCreatedAt !== rightCreatedAt
      ) {
        return leftCreatedAt - rightCreatedAt;
      }

      if (typeof leftCreatedAt === "number" && typeof rightCreatedAt !== "number") {
        return -1;
      }
      if (typeof leftCreatedAt !== "number" && typeof rightCreatedAt === "number") {
        return 1;
      }

      return left.index - right.index;
    })
    .map((item) => item.entry);
}

function insertPendingEntry(
  entries: AppServerThreadEntry[],
  pendingEntry: AppServerThreadEntry | undefined
): void {
  if (!pendingEntry) {
    return;
  }

  const existingIndex = entries.findIndex((entry) => entry.id === pendingEntry.id);
  if (existingIndex >= 0) {
    entries[existingIndex] = pendingEntry;
    return;
  }

  // A finished turn's work goes above its answer, however late its stamp or
  // sequence, so each tier below is capped at that answer.
  const pendingSequence = readRendererSequence(pendingEntry);
  const sequencedIndex =
    typeof pendingSequence === "number"
      ? entries.findIndex((entry) => {
          const entrySequence = readRendererSequence(entry);
          return (
            typeof entrySequence === "number"
            && entrySequence > pendingSequence
          );
        })
      : -1;
  if (sequencedIndex !== -1) {
    entries.splice(
      capAtTurnAnswer(entries, pendingEntry, sequencedIndex),
      0,
      pendingEntry,
    );
    return;
  }

  const pendingTurnId = pendingEntry.turn?.id;
  if (!pendingTurnId || isAssistantFinalMessage(pendingEntry)) {
    entries.push(pendingEntry);
    return;
  }

  const pendingCreatedAt = entryCreatedAt(pendingEntry);
  const timedIndex =
    typeof pendingCreatedAt === "number"
      ? entries.findIndex((entry) => {
          const entryCreated = entryCreatedAt(entry);
          return (
            entry.turn?.id === pendingTurnId &&
            typeof entryCreated === "number" &&
            entryCreated > pendingCreatedAt
          );
        })
      : -1;
  const placedIndex = capAtTurnAnswer(entries, pendingEntry, timedIndex);
  if (placedIndex !== -1) {
    entries.splice(placedIndex, 0, pendingEntry);
    return;
  }

  const finalMessageIndex = entries.findLastIndex((entry) => {
    if (entry.turn?.id !== pendingTurnId || !isAssistantFinalMessage(entry)) {
      return false;
    }

    const finalCreatedAt = entryCreatedAt(entry);
    return (
      typeof pendingCreatedAt !== "number" ||
      typeof finalCreatedAt !== "number"
    );
  });
  if (finalMessageIndex === -1) {
    entries.push(pendingEntry);
    return;
  }

  entries.splice(finalMessageIndex, 0, pendingEntry);
}

/**
 * The element to scroll to or measure for a `.transcript-list__item`. The
 * item is `display: contents` and has no box, so Chromium ignores
 * scrollIntoView on it and its rect is empty. The entry it holds has one.
 */
export function transcriptItemBox(item: Element): Element {
  return item.firstElementChild ?? item;
}

type WorkPhaseGroup = Extract<TranscriptRenderItem, { type: "workPhaseGroup" }>;
type TurnArtifactsItem = Extract<TranscriptRenderItem, { type: "turnArtifacts" }>;
type WorkPhaseRow = WorkPhaseGroup & { rowKey: number };
type WorkPhaseRows = {
  threadId?: string;
  items: Array<Extract<TranscriptRenderItem, { type: "entry" }> | TurnArtifactsItem | WorkPhaseRow>;
  groups: WorkPhaseRow[];
  nextKey: number;
};

function workPhaseTail(item: WorkPhaseGroup) {
  const tail = item.entries.at(-1);
  return item.collapsible && tail ? JSON.stringify([tail.turn?.id, tail.id]) : undefined;
}

function reconcileWorkPhaseRows(
  items: readonly TranscriptRenderItem[],
  threadId: string | undefined,
  previous: WorkPhaseRows | undefined,
  appended?: TranscriptRenderItem[],
): WorkPhaseRows {
  if (previous && appended) {
    let nextKey = previous.nextKey;
    const groups: WorkPhaseRow[] = [];
    const added = appended.map(item => {
      if (item.type !== "workPhaseGroup") return item;
      const row = { ...item, rowKey: nextKey++ };
      groups.push(row);
      return row;
    });
    return {
      threadId, items: appendTranscriptSnapshot(previous.items, added),
      groups: groups.length ? appendTranscriptSnapshot(previous.groups, groups) : previous.groups, nextKey,
    };
  }
  const prior = previous?.threadId === threadId ? previous : undefined;
  let nextKey = prior?.nextKey ?? 0;
  const byId = new Map<string, WorkPhaseRow[]>();
  const byTail = new Map<string, WorkPhaseRow | undefined>();
  for (const row of prior?.groups ?? []) {
    const sameId = byId.get(row.id) ?? [];
    sameId.push(row);
    byId.set(row.id, sameId);
    const tail = workPhaseTail(row);
    if (tail !== undefined) byTail.set(tail, byTail.has(tail) ? undefined : row);
  }
  const occurrences = new Map<string, number>();
  const seenTails = new Set<string>();
  const ids = new Set<string>();
  for (const item of items) {
    if (item.type === "workPhaseGroup") ids.add(item.id);
  }
  const rows = items.map((item) => {
    if (item.type !== "workPhaseGroup") return item;
    const occurrence = occurrences.get(item.id) ?? 0;
    occurrences.set(item.id, occurrence + 1);
    const tail = workPhaseTail(item);
    const priorTail = tail === undefined || seenTails.has(tail) ? undefined : byTail.get(tail);
    // Prepending history or backfilling work can rename a folded group by
    // changing its first entry. Keep its gallery mounted if the other end
    // still matches and the old group's exact identity has not survived.
    const match = byId.get(item.id)?.[occurrence]
      ?? (priorTail && !ids.has(priorTail.id) ? priorTail : undefined);
    const entries = match?.entries.length === item.entries.length
      && match.entries.every((entry, index) => entry === item.entries[index])
      ? match.entries : item.entries;
    const row = { ...item, entries, rowKey: match?.rowKey ?? nextKey++ };
    if (tail !== undefined) seenTails.add(tail);
    return row;
  });
  return { threadId, items: rows, groups: rows.filter(item => item.type === "workPhaseGroup"), nextKey };
}

/**
 * The loading and no-history states sit in the transcript's gutters, so they
 * line up with the turns that replace them. The frame is not the scroller and
 * never takes focus. The error state keeps its own inset.
 */
/** Fork from here props for one answer: none, dimmed with a reason, or live. */
function forkMessageProps(
  message: AppServerThreadMessageEntry,
  controlFor: ((message: AppServerThreadMessageEntry) => TurnForkControl | undefined) | undefined,
  onFork: ((message: AppServerThreadMessageEntry) => void) | undefined,
  busyMessageId: string | undefined,
): { onForkFromHere?: typeof onFork; forkDisabledReason?: string; forkBusy?: boolean } {
  const control = onFork ? controlFor?.(message) : undefined;
  if (!control) {
    return {};
  }
  return {
    onForkFromHere: onFork,
    ...(control.disabledReason ? { forkDisabledReason: control.disabledReason } : {}),
    ...(busyMessageId === message.id ? { forkBusy: true } : {}),
  };
}

function TranscriptPlaceholderFrame(props: { children: ReactNode }) {
  return (
    <div className="transcript-list" data-fade-top="hidden" data-fade-bottom="hidden">
      <div className="transcript-list__placeholder">{props.children}</div>
    </div>
  );
}

/** The local backend a transcript is read from, by its program name. */
function localTranscriptSourceLabel(backend: AppServerBackendKind): string {
  // The chip says "OpenAI" for the provider; the transcript comes from Codex.
  return backend === "codex" ? "Codex" : formatBackendLabel(backend);
}

export function TranscriptList(props: TranscriptListProps) {
  const renderStart = transcriptRecording ? performance.now() : undefined;
  const localInstanceId = useThreadLinkLocalInstanceId();
  const pendingLinkSource = useMemo(
    () => pendingEntryLinkSource(props.threadLinkSource, localInstanceId),
    [localInstanceId, props.threadLinkSource],
  );
  const appThread = useMemo(() => props.parentThreadId && props.parentThreadBackend === "codex" ? {
    api: props.desktopApi,
    peerCapabilities: props.peerCapabilities,
    inspectionOnly: props.inspectionOnly,
    owner: { backend: "codex" as const, threadId: props.parentThreadId,
      ...(props.threadLinkSource ? { federationTarget: { scope: "remote" as const, instanceId: props.threadLinkSource.instanceId } } : {}),
    },
  } : undefined, [props.desktopApi, props.peerCapabilities, props.inspectionOnly, props.parentThreadId, props.parentThreadBackend, props.threadLinkSource]);
  const pendingAssistantPreview = usePendingMarkdownPreview(props.threadId, props.pendingAssistantMessage);
  const pendingPosition = usePendingMessagePosition(pendingAssistantPreview, props.parentThreadBackend, props.threadId);
  const skills = props.skills ?? EMPTY_SKILLS;
  const scheduledReturn = props.prContextThread?.scheduledReturn;
  const peerStatus = props.prContextThread?.federation?.peerStatus;
  const waitingForTimer = scheduledReturn?.waiting && (!peerStatus || peerStatus === "connected")
    && (!props.pendingStatusText || props.pendingStatusText === "Thinking")
    && !props.pendingRequest && !props.pendingUserInput && !props.pendingMcpInteraction;
  const showPendingLine = Boolean(waitingForTimer || props.pendingStatusText || props.runningTurnUsageText);
  const agentCommandsStatus = props.pendingStatusText
    ? undefined
    : props.agentCommandsStatus;
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  // A selection in an answer quotes into this thread's composer, when this
  // window shows one.
  const quoteTarget = useQuoteTargetForThread(
    props.quoteThreadKey ?? (props.prContextThread && threadSummaryIdentityKey(props.prContextThread)),
  );
  const scrollContentRef = useRef<HTMLDivElement>(null);
  const readingRowPrefix = useId();
  const [readingAnchor] = useState(createTranscriptReadingAnchor);
  const bottomFollowFrameRef = useRef<number | undefined>(undefined);
  const snapshotRef = useRef<ScrollSnapshot | undefined>(undefined);
  const savedViewportsRef = useRef(new Map<string, ThreadViewportState>());
  // A remount can restore a reading position after an earlier send. Only a
  // request issued while this transcript is mounted should override it.
  const appliedReglueRequestKeyRef = useRef(props.reglueRequestKey);
  const olderPageRequestPendingRef = useRef(false);
  const olderPageRequestGenerationRef = useRef(0);
  const lastUnderflowHistoryRequestRef = useRef<string | undefined>(undefined);
  const latestHydrationPendingRef = useRef(false);
  const linkedMessageHistoryRequestRef = useRef<string | undefined>(undefined);
  const handledLinkedMessageRequestRef = useRef<string | undefined>(undefined);
  const [olderPageRequestSettledKey, setOlderPageRequestSettledKey] = useState(0);
  const [revealedMessage, setRevealedMessage] = useState<{ scope: string; id: string }>();
  const threadScope = JSON.stringify([props.threadLinkSource?.instanceId, props.threadLinkSource?.backend ?? props.parentThreadBackend, props.threadId]);
  const [draftValues] = useState(() => new Map<string, AsyncQuestionDraft[]>());
  const questionDrafts = useMemo(() => ({ scope: threadScope, values: draftValues }), [threadScope, draftValues]);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string>();
  const [planDraftValues] = useState(() => new Map<string, PlanFeedbackDraft>());
  const planFeedbackDrafts = useMemo<PlanFeedbackDrafts>(() => ({
    read: (planId) => planDraftValues.get(`${threadScope}\0${planId}`),
    write: (planId, draft) => {
      const key = `${threadScope}\0${planId}`;
      if (draft) planDraftValues.set(key, draft);
      else planDraftValues.delete(key);
    },
  }), [planDraftValues, threadScope]);
  const planReviewFor = usePlanReviews({
    threadScope,
    entries: props.entries,
    threadRunning: props.activeTurnId !== undefined || Boolean(props.pendingStatusText),
    hasPendingRequest: Boolean(props.pendingRequest || props.pendingUserInput || props.pendingMcpInteraction),
    handlers: props.planReview,
  });
  const isGluedToBottomRef = useRef(true);
  // An explicit request for the latest message (the button, End, or a reglue
  // after sending) holds the bottom until the reader's next input, or until
  // scrolling stays quiet for HOLD_QUIET_FRAMES. Chromium does not cancel a
  // running keyboard smooth scroll when scrollTop is assigned; it shifts the
  // animation and keeps delivering the earlier gesture's upward movement
  // after the jump. Without the hold, those scroll events read as the reader
  // leaving the bottom. The quiet-frame end keeps scrolls that arrive without
  // DOM input, such as assistive technology moving to an earlier message,
  // from being reverted long after the jump.
  const heldAtLatestRef = useRef(false);
  const holdRepinnedRef = useRef(false);
  const holdFrameRef = useRef<number | undefined>(undefined);
  const [hasContentBelow, setHasContentBelow] = useState(false);
  // Top-edge fade visibility (issue #240). The bottom-fade visibility
  // is the inverse of `hasContentBelow` — we already track that to
  // drive the scroll-to-bottom button — so it doesn't get a separate
  // state. `isAtTop` defaults to `true` so the top fade is hidden on
  // first paint (the typical state before any scroll has happened);
  // the post-mount `syncScrollState` corrects it for threads that
  // hydrate at a saved-scroll position other than the top.
  const [isAtTop, setIsAtTop] = useState(true);
  const [
    uncontrolledExpandedCommentaryGroupIds,
    setUncontrolledExpandedCommentaryGroupIds,
  ] = useState(() => new Set<string>());
  const controlledExpandedCommentaryGroupIds = useMemo(
    () =>
      props.expandedWorkPhaseGroupIds === undefined
        ? undefined
        : new Set(props.expandedWorkPhaseGroupIds),
    [props.expandedWorkPhaseGroupIds]
  );
  const expandedCommentaryGroupIds =
    controlledExpandedCommentaryGroupIds
    ?? uncontrolledExpandedCommentaryGroupIds;
  const controlledExpandedActivityIds = useMemo(
    () =>
      props.expandedActivityIds === undefined
        ? undefined
        : new Set(props.expandedActivityIds),
    [props.expandedActivityIds]
  );
  const [uncontrolledExpandedReasoningIds, setUncontrolledExpandedReasoningIds] = useState<Set<string>>(
    () => new Set(),
  );
  const expandedReasoningIds = controlledExpandedActivityIds ?? uncontrolledExpandedReasoningIds;
  const onExpandedWorkPhaseGroupIdsChange =
    props.onExpandedWorkPhaseGroupIdsChange;
  const onExpandedActivityIdsChange = props.onExpandedActivityIdsChange;
  const [renderNow, setRenderNow] = useState(() => Date.now());
  // Underflow, deep links and scroll events must not silently retry a
  // refused page or clear the failure before the operator can act.
  const canLoadOlder = typeof props.error !== "object" && Boolean(
    props.pagination?.supportsPagination && props.pagination.hasPreviousPage
  );
  // True whenever earlier transcript history is not yet in `props.entries`
  // (either older pages exist or initial history is still loading / failed).
  // Historical SQLite augmentation rows predating the loaded slice stay hidden
  // until that portion of the thread is loaded.
  const hasUnloadedHistory = Boolean(props.pagination?.hasPreviousPage)
    || (props.entries.length === 0 && (props.loading || Boolean(props.error)));
  const loading = props.loading;
  const loadingMore = props.loadingMore;
  // A workflow receipt identifies a turn, not a transcript entry. Resolve
  // against this thread only. Never fall back to the newest message.
  const linkedTurnId = props.linkedTurnId;
  const linkedMessageId = useMemo(() => linkedTurnId
    ? props.entries.find(entry => entry.type === "message" && entry.turn?.id === linkedTurnId)?.id
    : props.linkedMessageId, [props.entries, props.linkedMessageId, linkedTurnId]);
  const linkedMessageRequestKey = props.linkedMessageRequestKey;
  const onLinkedMessageHandled = props.onLinkedMessageHandled;
  const onLoadOlder = props.onLoadOlder;
  // Short replies can underfill the viewport indefinitely. Leave network
  // gaps explicit (arming on top-edge upward scroll bump, loading on a second
  // bump or click), while retaining the normal expansion of local rows.
  const windowedHistory = props.pagination?.window;
  const explicitGap = !!windowedHistory && !props.pagination?.localHiddenCount;
  const remoteTopBumpRef = useRef<RemoteTopBumpState>(INITIAL_REMOTE_TOP_BUMP_STATE);
  const remoteTopBumpTimerRef = useRef<number | undefined>(undefined);
  const [remoteTopBumpArmed, setRemoteTopBumpArmed] = useState(false);
  const clearRemoteTopBumpTimer = useCallback(() => {
    if (remoteTopBumpTimerRef.current !== undefined) {
      window.clearTimeout(remoteTopBumpTimerRef.current);
      remoteTopBumpTimerRef.current = undefined;
    }
  }, []);
  const resetRemoteTopBump = useCallback(() => {
    clearRemoteTopBumpTimer();
    remoteTopBumpRef.current = INITIAL_REMOTE_TOP_BUMP_STATE;
    setRemoteTopBumpArmed(false);
  }, [clearRemoteTopBumpTimer]);
  useEffect(() => {
    olderPageRequestGenerationRef.current += 1;
    olderPageRequestPendingRef.current = false;
    lastUnderflowHistoryRequestRef.current = undefined;
    latestHydrationPendingRef.current = false;
    resetRemoteTopBump();
  }, [props.threadId, resetRemoteTopBump]);
  useEffect(() => {
    if (!explicitGap || !canLoadOlder || loading || loadingMore) {
      resetRemoteTopBump();
    }
  }, [canLoadOlder, explicitGap, loading, loadingMore, resetRemoteTopBump]);
  useEffect(() => () => {
    clearRemoteTopBumpTimer();
  }, [clearRemoteTopBumpTimer]);
  useEffect(() => {
    if (!loadingMore) {
      // The parent can cancel an older-page read by starting a fresher thread
      // hydration. Mirror that cancellation locally so a stale promise cannot
      // leave scroll pagination locked after loadingMore returns to false.
      olderPageRequestPendingRef.current = false;
    }
  }, [loadingMore]);
  useEffect(() => {
    if (loading) {
      latestHydrationPendingRef.current = true;
      olderPageRequestPendingRef.current = false;
      return;
    }
    if (!latestHydrationPendingRef.current) {
      return;
    }

    latestHydrationPendingRef.current = false;
    olderPageRequestPendingRef.current = false;
    lastUnderflowHistoryRequestRef.current = undefined;
  }, [loading]);
  const canRequestOlderPage = useCallback(
    () => canLoadOlder && !loading && !loadingMore && !olderPageRequestPendingRef.current,
    [canLoadOlder, loading, loadingMore],
  );
  const requestOlderPage = useCallback((): boolean => {
    if (!canRequestOlderPage()) {
      return false;
    }

    olderPageRequestPendingRef.current = true;
    const requestGeneration = olderPageRequestGenerationRef.current;
    const releaseRequestLock = (): void => {
      if (olderPageRequestGenerationRef.current === requestGeneration) {
        olderPageRequestPendingRef.current = false;
        setOlderPageRequestSettledKey((current) => current + 1);
      }
    };
    try {
      void onLoadOlder().then(
        releaseRequestLock,
        releaseRequestLock,
      );
    } catch (error) {
      releaseRequestLock();
      throw error;
    }
    return true;
  }, [canRequestOlderPage, onLoadOlder]);
  const requestOlderPageIfUnderflowing = useCallback(() => {
    if (explicitGap || !canRequestOlderPage()) {
      return;
    }
    const container = scrollContainerRef.current;
    if (!container) {
      return;
    }
    const historySignature = [
      props.threadId ?? "",
      props.pagination?.previousCursor ?? "",
      props.entries[0]?.id ?? "",
      props.entries.length,
    ].join(":");
    if (lastUnderflowHistoryRequestRef.current === historySignature) {
      return;
    }
    const viewportHeight = container.clientHeight;
    if (viewportHeight <= 0 || container.scrollHeight > viewportHeight) {
      return;
    }
    if (requestOlderPage()) {
      lastUnderflowHistoryRequestRef.current = historySignature;
    }
  }, [
    canRequestOlderPage,
    explicitGap,
    props.pagination?.previousCursor,
    props.entries,
    props.threadId,
    requestOlderPage,
  ]);
  const hasPendingContent = Boolean(
    props.pendingActivityEntry ||
      props.pendingProtocolActivityEntries?.length ||
      props.pendingUsageActivityEntry ||
      props.pendingAssistantMessage ||
      props.transientMessage ||
      props.transientMessages?.length ||
      props.pendingPlanEntry ||
      props.pendingRequest ||
      props.pendingMcpInteraction ||
      props.pendingUserInput ||
      showPendingLine ||
      agentCommandsStatus
  );
  const pendingRequestActions = useMemo(
    () =>
      props.pendingRequest ? buildPendingRequestActions(props.pendingRequest) : [],
    [props.pendingRequest],
  );

  const threadLinks = useThreadLinks();
  const preparedLaunched = useMemo(
    () =>
      prepareLaunchedThreadEntries({
        launchedTodos: props.launchedTodos,
        launchedThreads: props.launchedThreads,
        ownerInstanceId: props.threadLinkSource?.instanceId,
        localInstanceId: threadLinks?.localInstanceId,
      }),
    [
      props.launchedThreads,
      props.launchedTodos,
      props.threadLinkSource?.instanceId,
      threadLinks?.localInstanceId,
    ],
  );
  const launchedRecordById = preparedLaunched.byId;

  const replayOnly = !props.pendingPlanEntry && !props.pendingActivityEntry
    && !props.pendingProtocolActivityEntries?.length && !props.pendingUsageActivityEntry && !pendingPosition
    && !props.transientMessages?.length && !props.transientMessage && !props.permissionTransitions?.length
    && !props.messagingBindingTransitions?.length && !props.questionnaireActivities?.length
    && !props.turnFailures?.length && !props.rewinds?.length && !preparedLaunched.syntheticEntries.length;
  const replayRef = useRef<{
    entries: AppServerThreadEntry[];
    anchored?: AppServerThreadEntry[];
    totalTurns: Set<string>;
    reviewTurnIds: Set<string>;
    turnStartedAt: Map<string, number>;
    replyPairs: Array<[string, string]>;
  }>(undefined);
  const replay = useMemo(() => {
    const previous = replayRef.current;
    if (previous?.entries === props.entries) {
      if (!replayOnly || previous.anchored) return previous;
      return { ...previous, anchored: previous.totalTurns.size ? anchorTurnUsageEntries(props.entries) : props.entries };
    }
    const append = previous && isTranscriptAppend(previous.entries, props.entries);
    if (previous && !append && isTranscriptTailRevision(previous.entries, props.entries)) {
      const prevTail = previous.entries.at(-1);
      const nextTail = props.entries.at(-1);
      if (
        prevTail?.type === "reasoning"
        && nextTail?.type === "reasoning"
        && prevTail.turn?.id === nextTail.turn?.id
        && prevTail.turn?.startedAt === nextTail.turn?.startedAt
        && (!nextTail.turn?.id || !previous.totalTurns.has(nextTail.turn.id))
      ) {
        let anchored: AppServerThreadEntry[] | undefined;
        if (replayOnly) {
          if (previous.anchored && previous.anchored !== previous.entries) {
            anchored = previous.anchored.at(-1) === prevTail
              ? replaceTranscriptTail(previous.anchored, nextTail)
              : anchorTurnUsageEntries(props.entries);
          } else if (previous.totalTurns.size && !previous.anchored) {
            anchored = anchorTurnUsageEntries(props.entries);
          } else {
            anchored = props.entries;
          }
        }
        return {
          entries: props.entries,
          anchored,
          totalTurns: previous.totalTurns,
          reviewTurnIds: previous.reviewTurnIds,
          turnStartedAt: previous.turnStartedAt,
          replyPairs: previous.replyPairs,
        };
      }
    }
    const changed = append ? props.entries.slice(previous.entries.length) : props.entries;
    let totalTurns = append ? previous.totalTurns : new Set<string>();
    let reviewTurnIds = append ? previous.reviewTurnIds : new Set<string>();
    let turnStartedAt = append ? previous.turnStartedAt : new Map<string, number>();
    const replies: Array<[string, string]> = [];
    let needsAnchor = false;
    for (const entry of changed) {
      const total = turnUsageEntryTurnId(entry);
      if (total !== undefined) {
        if (!totalTurns.has(total)) {
          if (totalTurns === previous?.totalTurns) totalTurns = new Set(totalTurns);
          totalTurns.add(total);
        }
        needsAnchor = true;
      }
      if (entry.turn?.id && totalTurns.has(entry.turn.id)) needsAnchor = true;
      if (entry.type === "review" && entry.turn?.id && !reviewTurnIds.has(entry.turn.id)) {
        if (reviewTurnIds === previous?.reviewTurnIds) reviewTurnIds = new Set(reviewTurnIds);
        reviewTurnIds.add(entry.turn.id);
      }
      if (entry.turn?.id && typeof entry.turn.startedAt === "number") {
        const existingStartedAt = turnStartedAt.get(entry.turn.id);
        if (existingStartedAt === undefined || entry.turn.startedAt < existingStartedAt) {
          if (turnStartedAt === previous?.turnStartedAt) turnStartedAt = new Map(turnStartedAt);
          turnStartedAt.set(entry.turn.id, entry.turn.startedAt);
        }
      }
      if (entry.type === "message" && entry.role === "user") {
        for (const reply of parseCodexAsyncQuestionReply(entry.text) ?? []) replies.push([reply.questionItemId, reply.answer]);
      }
    }
    const replyPairs = append ? (replies.length ? previous.replyPairs.concat(replies) : previous.replyPairs) : replies;
    let anchored: AppServerThreadEntry[] | undefined;
    if (replayOnly) {
      if (needsAnchor || (totalTurns.size && !previous?.anchored)) {
        anchored = anchorTurnUsageEntries(props.entries);
      } else if (append && previous.anchored && previous.anchored !== previous.entries) {
        anchored = appendTranscriptSnapshot(previous.anchored, changed);
      } else {
        anchored = props.entries;
      }
    }
    return { entries: props.entries, anchored, totalTurns, reviewTurnIds, turnStartedAt, replyPairs };
  }, [props.entries, replayOnly]);
  useLayoutEffect(() => {
    replayRef.current = replay;
    if (renderStart !== undefined) transcriptCommit(renderStart);
  });

  const transcriptEntries = useMemo(() => {
    if (replayOnly && replay.anchored) {
      return replay.anchored;
    }
    const entries = [...props.entries];
    const transientMessageEntries: AppServerThreadMessageEntry[] =
      (props.transientMessages ??
        (props.transientMessage ? [props.transientMessage] : []))
        .map((transientMessage) => ({
          ...transientMessage,
          type: "message",
        }));
    for (const pendingEntry of pendingEntriesInEventOrder([
      props.pendingPlanEntry,
      props.pendingActivityEntry,
      ...(props.pendingProtocolActivityEntries ?? []),
      props.pendingUsageActivityEntry,
      pendingPosition,
      ...transientMessageEntries,
    ])) {
      insertPendingEntry(entries, pendingEntry);
    }
    // When earlier history is still unloaded and no entries are present yet,
    // skip SQLite augmentation rows so old metadata never flashes over the
    // loading or error state.
    if (hasUnloadedHistory && entries.length === 0) {
      return entries;
    }
    const syntheticWindow: SyntheticTranscriptWindowOptions | undefined = hasUnloadedHistory
      ? {
          hasUnloadedHistory: true,
          prependAnchorId: props.prependAnchorId,
          windowStartAt: resolveSyntheticWindowStartAt(entries, props.prependAnchorId),
        }
      : undefined;
    // Pending rows (a pending total included) and synthetic rows (transitions,
    // questionnaires, turn failures, rewinds, launched child threads) are
    // placed by time. A row of a turn placed after that turn's total would
    // leave the total mid-turn, so the rendered list ends with each total back
    // at the end of its turn.
    return anchorTurnUsageEntries(
      injectPreparedLaunchedThreads(
        injectRewindMarkers(
          injectTurnFailures(
            injectQuestionnaireActivities(
              injectMessagingBindingTransitions(
                injectPermissionTransitions(entries, props.permissionTransitions, syntheticWindow),
                props.messagingBindingTransitions,
                syntheticWindow,
              ),
              props.questionnaireActivities,
              syntheticWindow,
            ),
            props.turnFailures,
            syntheticWindow,
          ),
          props.rewinds,
          syntheticWindow,
        ),
        preparedLaunched.syntheticEntries,
        {
          hasPreviousPage: hasUnloadedHistory,
          prependAnchorId: props.prependAnchorId,
        },
      ),
    );
  }, [
    hasUnloadedHistory,
    preparedLaunched.syntheticEntries,
    replayOnly,
    replay.anchored,
    props.entries,
    props.pendingActivityEntry,
    props.pendingProtocolActivityEntries,
    props.pendingUsageActivityEntry,
    pendingPosition,
    props.prependAnchorId,
    props.transientMessage,
    props.transientMessages,
    props.pendingPlanEntry,
    props.messagingBindingTransitions,
    props.permissionTransitions,
    props.questionnaireActivities,
    props.turnFailures,
    props.rewinds,
  ]);
  const canUndoRewind = Boolean(props.rewindUndo);
  const undoableRewind = useMemo(
    () => canUndoRewind ? undoableRewindId(transcriptEntries, props.rewinds) : undefined,
    [canUndoRewind, props.rewinds, transcriptEntries],
  );
  // Replies to Codex async questions, keyed by the question they name. The
  // window is a contiguous tail, so a reply to any visible question is here.
  // Only user messages carry replies, so read directly from history + transient
  // user messages rather than rescanning the entire transcript on every 100ms
  // streaming assistant preview delta.
  const asyncQuestionReplyKey = useMemo(() => {
    const pairs = [...replay.replyPairs];
    const transients =
      props.transientMessages ??
      (props.transientMessage ? [props.transientMessage] : []);
    for (const transient of transients) {
      if (transient.role !== "user") {
        continue;
      }
      const replies = parseCodexAsyncQuestionReply(transient.text);
      if (replies) {
        for (const reply of replies) {
          pairs.push([reply.questionItemId, reply.answer]);
        }
      }
    }
    return JSON.stringify(pairs);
  }, [replay.replyPairs, props.transientMessage, props.transientMessages]);
  const asyncQuestionReplies = useMemo(
    () => new Map<string, string>(JSON.parse(asyncQuestionReplyKey) as Array<[string, string]>),
    [asyncQuestionReplyKey],
  );
  const alwaysVisibleEntryIds = useMemo(() => {
    const ids = new Set((props.transientMessages ?? (props.transientMessage ? [props.transientMessage] : []))
      .map(message => message.id));
    if (linkedMessageId) ids.add(linkedMessageId);
    if (revealedMessage?.scope === threadScope) ids.add(revealedMessage.id);
    return ids;
  }, [threadScope, revealedMessage, linkedMessageId, props.transientMessage, props.transientMessages]);
  // `directoryPaths` is rebuilt by the caller on every render, so passing the
  // array itself would hand every transcript row and the pending approval card
  // a new prop on every streamed item.
  // NUL is the one byte a path cannot contain, so the key round-trips a
  // directory name that holds a newline.
  const directoryPathsKey = (props.directoryPaths ?? []).join("\u0000");
  const stableDirectoryPaths = useMemo(
    () => (directoryPathsKey ? directoryPathsKey.split("\u0000") : undefined),
    [directoryPathsKey],
  );
  // Only file-change approvals without embedded or request-carried file lists
  // infer files from transcript activity; keep command and self-contained
  // approvals O(1) across unrelated streaming deltas.
  const pendingApprovalEntries = useMemo(() => {
    const request = props.pendingRequest;
    if (!request || !pendingRequestNeedsTranscriptEntries(request)) {
      return undefined;
    }
    return transcriptEntries;
  }, [props.pendingRequest, transcriptEntries]);

  const pendingApprovalContext = useMemo(
    () =>
      props.pendingRequest
        ? buildPendingRequestApprovalContext(props.pendingRequest, {
            directoryPaths: stableDirectoryPaths,
            entries: pendingApprovalEntries,
          })
        : undefined,
    [pendingApprovalEntries, props.pendingRequest, stableDirectoryPaths],
  );
  const livePendingReasoning = useMemo(
    () =>
      selectLivePendingReasoningEntry({
        entries: transcriptEntries,
        activeTurnId: props.activeTurnId,
        pendingStatusText: props.pendingStatusText,
        alwaysVisibleEntryIds,
        reviewTurnIds: replay.reviewTurnIds,
      }),
    [
      alwaysVisibleEntryIds,
      props.activeTurnId,
      props.pendingStatusText,
      replay.reviewTurnIds,
      transcriptEntries,
    ],
  );
  const livePendingReasoningId = livePendingReasoning?.id;
  const committedProjection = useRef<{ projection: TranscriptProjection; rows: WorkPhaseRows }>(undefined);
  const snapshot = useMemo(() => {
    const previous = committedProjection.current;
    const projection = projectTranscriptAppend({
      entries: transcriptEntries,
      backend: props.parentThreadBackend,
      activeTurnId: props.activeTurnId,
      activeTurnStartedAt: props.activeTurnStartedAt,
      activeMessageId: props.transientMessage?.id ?? props.pendingAssistantMessage?.id,
      alwaysVisibleEntryIds,
      hiddenReasoningEntryId: livePendingReasoningId,
      now: renderNow,
    }, previous?.projection, props.threadId);
    const rows =
      previous
      && projection.items === previous.projection.items
      && previous.rows.threadId === props.threadId
        ? previous.rows
        : reconcileWorkPhaseRows(projection.items, props.threadId, previous?.rows, projection.appendedItems);
    return { projection, rows };
  }, [
    props.activeTurnId,
    props.activeTurnStartedAt,
    props.parentThreadBackend,
    props.pendingAssistantMessage?.id,
    props.threadId,
    props.transientMessage?.id,
    alwaysVisibleEntryIds,
    livePendingReasoningId,
    renderNow,
    transcriptEntries,
  ]);
  useLayoutEffect(() => { committedProjection.current = snapshot; }, [snapshot]);
  const projectedRows = snapshot.rows;
  const transcriptRenderItems = projectedRows.items;
  const pendingRowIndex = useMemo(() => pendingPosition && transcriptRenderItems.findIndex(item =>
    item.type === "entry"
      ? item.entry === pendingPosition
      : item.type === "workPhaseGroup"
        ? item.entries.includes(pendingPosition)
        : false),
  [pendingPosition, transcriptRenderItems]);
  const visibleItemCount =
    transcriptEntries.length +
    (showPendingLine ? 1 : 0) +
    (agentCommandsStatus ? 1 : 0) +
    (props.pendingRequest ? 1 : 0) +
    (props.pendingMcpInteraction ? 1 : 0) +
    (props.pendingUserInput ? 1 : 0);
  const hasTranscriptContent = transcriptEntries.length > 0;
  useEffect(() => {
    if (props.expandedWorkPhaseGroupIds === undefined) {
      setUncontrolledExpandedCommentaryGroupIds(new Set());
    }
  }, [props.expandedWorkPhaseGroupIds, props.threadId]);
  useEffect(() => {
    if (props.expandedActivityIds === undefined) {
      setUncontrolledExpandedReasoningIds(new Set());
    }
  }, [props.expandedActivityIds, props.threadId]);

  const resolvedActiveTurnStartedAt = useMemo(() => {
    if (!props.activeTurnId) {
      return undefined;
    }
    if (replayOnly) {
      const recordedStartedAt = replay.turnStartedAt.get(props.activeTurnId);
      return typeof props.activeTurnStartedAt === "number" && typeof recordedStartedAt === "number"
        ? Math.min(props.activeTurnStartedAt, recordedStartedAt)
        : props.activeTurnStartedAt ?? recordedStartedAt;
    }
    return resolveActiveTurnStartedAt(
      transcriptEntries,
      props.activeTurnId,
      props.activeTurnStartedAt,
    );
  }, [
    props.activeTurnId,
    props.activeTurnStartedAt,
    replay.turnStartedAt,
    replayOnly,
    transcriptEntries,
  ]);

  useEffect(() => {
    if (typeof resolvedActiveTurnStartedAt !== "number") {
      return undefined;
    }

    const firstEligibleAt =
      resolvedActiveTurnStartedAt + ACTIVE_WORK_GROUP_THRESHOLD_MS + 1;
    const delayMs = Math.max(firstEligibleAt - Date.now(), 0);
    if (delayMs === 0) {
      setRenderNow((current) =>
        current > resolvedActiveTurnStartedAt + ACTIVE_WORK_GROUP_THRESHOLD_MS
          ? current
          : Date.now()
      );
      return undefined;
    }

    const timeout = window.setTimeout(() => {
      setRenderNow(Date.now());
    }, delayMs);
    return () => {
      window.clearTimeout(timeout);
    };
  }, [resolvedActiveTurnStartedAt]);

  const controlledExpandedCommentaryGroupIdsRef = useRef(controlledExpandedCommentaryGroupIds);
  controlledExpandedCommentaryGroupIdsRef.current = controlledExpandedCommentaryGroupIds;
  const onExpandedWorkPhaseGroupIdsChangeRef = useRef(onExpandedWorkPhaseGroupIdsChange);
  onExpandedWorkPhaseGroupIdsChangeRef.current = onExpandedWorkPhaseGroupIdsChange;
  const descriptorCache = useRef<{
    groups: WorkPhaseRow[];
    byId: Map<string, WorkPhaseGroupToggleDescriptor>;
    byKey: Map<string, WorkPhaseGroupToggleDescriptor>;
    slots: Map<string, number>;
    length: number;
  }>(undefined);
  const descriptors = useMemo(() => {
    const prior = descriptorCache.current;
    const groups = projectedRows.groups;
    if (prior && prior.length === prior.groups.length && isRecordedTranscriptAppend(prior.groups, groups)) {
      const added = groups.slice(prior.length);
      // Old renders can share the maps if all their existing lookups stay
      // valid. A repeated ID or toggle key takes the full ordinal calculation.
      if (added.every(group => !prior.byId.has(group.id))) {
        prior.length = groups.length;
        const suffix = buildWorkPhaseGroupToggleDescriptors(added, prior.slots);
        if (![...suffix.values()].some(value => prior.byKey.has(workPhaseGroupToggleKey(value)))) {
          for (const [id, descriptor] of suffix) {
            prior.byId.set(id, descriptor);
            prior.byKey.set(workPhaseGroupToggleKey(descriptor), descriptor);
          }
          return { ...prior, groups };
        }
      }
    }
    const slots = new Map<string, number>();
    const byId = buildWorkPhaseGroupToggleDescriptors(groups, slots);
    const byKey = new Map<string, WorkPhaseGroupToggleDescriptor>();
    for (const value of byId.values()) byKey.set(workPhaseGroupToggleKey(value), value);
    return { groups, byId, byKey, slots, length: groups.length };
  }, [projectedRows.groups]);
  useLayoutEffect(() => { descriptorCache.current = descriptors; }, [descriptors]);
  const workPhaseGroupDescriptors = descriptors.byId;
  const toggleCommentaryGroup = useCallback((groupId?: string) => {
    if (!groupId) {
      return;
    }
    const descriptor = descriptorCache.current?.byKey.get(groupId);
    const toggle = (current: Set<string>): Set<string> => {
      if (descriptor) {
        return toggleWorkPhaseGroupKey(current, descriptor);
      }
      const next = new Set(current);
      if (next.has(groupId)) {
        next.delete(groupId);
      } else {
        next.add(groupId);
      }
      return next;
    };

    const controlled = controlledExpandedCommentaryGroupIdsRef.current;
    if (controlled) {
      onExpandedWorkPhaseGroupIdsChangeRef.current?.([
        ...toggle(controlled),
      ]);
      return;
    }

    setUncontrolledExpandedCommentaryGroupIds(toggle);
  }, []);

  const setActivityExpanded = useCallback((activityId: string, expanded: boolean) => {
    if (!controlledExpandedActivityIds) {
      return;
    }

    const next = new Set(controlledExpandedActivityIds);
    if (expanded) {
      next.add(activityId);
    } else {
      next.delete(activityId);
    }
    onExpandedActivityIdsChange?.([...next]);
  }, [controlledExpandedActivityIds, onExpandedActivityIdsChange]);

  const setReasoningExpanded = useCallback((entryId: string, expanded: boolean) => {
    if (controlledExpandedActivityIds) {
      setActivityExpanded(entryId, expanded);
      return;
    }
    setUncontrolledExpandedReasoningIds((current) => {
      if (expanded === current.has(entryId)) {
        return current;
      }
      const next = new Set(current);
      if (expanded) {
        next.add(entryId);
      } else {
        next.delete(entryId);
      }
      return next;
    });
  }, [controlledExpandedActivityIds, setActivityExpanded]);

  // The to-do view can supply a new opener on a sidebar update. Its availability
  // affects the launch chip, while a click should call the latest opener.
  const openLaunchedTodo = useEventCallback((todo: ThreadTodo) => props.onOpenLaunchedTodoThread?.(todo));
  const onOpenStartedThread = props.onOpenLaunchedTodoThread ? openLaunchedTodo : undefined;
  const rewindMessageIds = props.rewind?.messageIds;
  const onOpenRewind = props.rewind?.onOpen;
  const rewindDisabledReason = props.rewind?.disabledReason;
  const openRewindMessageId = props.rewind?.openMessageId;
  const rewindConfirmation = props.rewind?.confirmation;
  const rewindUndo = undoableRewind ? props.rewindUndo : undefined;
  const forkControlFor = props.forkFromTurn?.controlFor;
  const onForkFromHere = props.forkFromTurn?.onFork;
  const forkBusyMessageId = props.forkFromTurn?.busyMessageId;
  // A sidebar update or a pending request can change the surrounding view while
  // every history row stays the same. Keep its DOM anchor ids with the same rows.
  const activityControlled = controlledExpandedActivityIds !== undefined;
  const searchContext = useMemo(() => ({ stableDirectoryPaths, skills, activityControlled }),
    [stableDirectoryPaths, skills, activityControlled]);
  const disclosureKeys = useCallback((index: number) => {
    const item = transcriptRenderItems[index]!;
    if (item.type === "entry") {
      const { entry } = item;
      const questions = asyncQuestionsOfEntry(entry);
      return questions
        ? [entry.id, ...questions.map((_, i) => codexAsyncQuestionItemId(entry.id, i))]
        : [entry.id];
    }
    if (item.type === "turnArtifacts") {
      return [item.id];
    }
    const group = workPhaseGroupDescriptors.get(item.id) ?? item;
    return [workPhaseGroupToggleKey(group), workPhaseGroupLegacyToggleKey(group), ...item.entries.map(entry => entry.id)];
  }, [transcriptRenderItems, workPhaseGroupDescriptors]);
  const searchPresentation = useMemo(() => ({
    context: searchContext, keys: disclosureKeys, groups: expandedCommentaryGroupIds, activities: controlledExpandedActivityIds,
    replies: asyncQuestionReplies, sentAnswers: props.sentAsyncQuestionAnswers, dismissed: props.dismissedAsyncQuestionMessageIds,
  }), [searchContext, disclosureKeys, expandedCommentaryGroupIds, controlledExpandedActivityIds,
    asyncQuestionReplies, props.sentAsyncQuestionAnswers, props.dismissedAsyncQuestionMessageIds]);
  const rowCache = useRef<{
    items: WorkPhaseRows["items"];
    rows: TranscriptWindowRow[];
    counts: { occurrences: Map<string | number, number>; groupOccurrences: Map<string, number>; length: number };
    positions: Map<string, number>;
  }>(undefined);
  const rowSnapshot = useMemo(() => {
    const prior = rowCache.current;
    const append = prior && prior.counts.length === prior.items.length && isRecordedTranscriptAppend(prior.items, transcriptRenderItems);
    const counts = append ? prior.counts : { occurrences: new Map<string | number, number>(), groupOccurrences: new Map<string, number>(), length: 0 };
    const { occurrences, groupOccurrences } = counts;
    // Row id → index, extended on append like the counts. An older render
    // can share the map; lookups check the index against its own row count.
    const positions = append ? prior.positions : new Map<string, number>();
    const offset = append ? prior.items.length : 0;
    const changed = append ? transcriptRenderItems.slice(prior.items.length) : transcriptRenderItems;
    const added = changed.map((item, at) => {
      const key =
        item.type === "workPhaseGroup"
          ? item.rowKey
          : item.type === "turnArtifacts"
            ? item.id
            : item.entry.id;
      const occurrence = occurrences.get(key) ?? 0;
      occurrences.set(key, occurrence + 1);
      const groupOccurrence = item.type === "workPhaseGroup" ? groupOccurrences.get(item.id) ?? 0 : 0;
      if (item.type === "workPhaseGroup") groupOccurrences.set(item.id, groupOccurrence + 1);
      const turn =
        item.type === "workPhaseGroup"
          ? item.entries[0]?.turn
          : item.type === "turnArtifacts"
            ? item.turn
            : item.entry.turn;
      const id = readingRowPrefix + JSON.stringify([props.threadId, key, occurrence]);
      positions.set(id, offset + at);
      return {
        id,
        key:
          item.type === "entry"
            ? JSON.stringify(["entry", item.entry.id, occurrence])
            : item.type === "turnArtifacts"
              ? JSON.stringify(["turnArtifacts", item.id, occurrence])
              : JSON.stringify(["group", item.id, groupOccurrence]),
        searchIdentity: item.type === "entry" ? item.entry : item,
        entryId: item.type === "entry" ? item.entry.id : undefined,
        turnId: item.type === "turnArtifacts" ? item.turnId : turn?.id,
        turnTime: turn?.completedAt ?? turn?.startedAt,
      };
    });
    counts.length = transcriptRenderItems.length;
    return { items: transcriptRenderItems, counts, positions, rows: append ? appendTranscriptSnapshot(prior.rows, added) : added };
  }, [props.threadId, readingRowPrefix, transcriptRenderItems]);
  useLayoutEffect(() => { rowCache.current = rowSnapshot; }, [rowSnapshot]);
  const rows = rowSnapshot.rows;
  // The row the "New" line sits above, by id: older pages prepend rows and
  // move its index, and a moved index alone must not re-render every row.
  // Both scans below resume on an append, as the rows do: a streamed append
  // must not read the history above it.
  const visitThread = props.prContextThread;
  const visitWatermark = useUnreadVisitWatermark(
    visitThread ? threadSummaryIdentityKey(visitThread) : undefined,
    visitThread?.inbox,
    visitThread?.linkedDirectories,
  );
  const unreadWatermark = props.unreadWatermark ?? visitWatermark;
  const boundaryCache = useRef<{ items: WorkPhaseRows["items"]; scan: UnreadBoundaryScan }>(undefined);
  const unreadBoundary = useMemo(() => {
    const prior = boundaryCache.current;
    const resume = prior && isRecordedTranscriptAppend(prior.items, transcriptRenderItems) ? prior.scan : undefined;
    return { items: transcriptRenderItems, scan: scanUnreadBoundary(transcriptRenderItems, unreadWatermark, resume) };
  }, [transcriptRenderItems, unreadWatermark]);
  useLayoutEffect(() => { boundaryCache.current = unreadBoundary; }, [unreadBoundary]);
  const unreadBoundaryIndex = unreadBoundary.scan.index;
  const unreadBoundaryRowId = unreadBoundaryIndex === undefined ? undefined : rows[unreadBoundaryIndex]?.id;
  const failedTurnIds = useMemo(
    () => new Set((props.turnFailures ?? []).map(failure => failure.turnId)),
    [props.turnFailures],
  );
  const waitingOnOperator = Boolean(props.pendingRequest || props.pendingMcpInteraction || props.pendingUserInput);
  const turnScanCache = useRef<{ items: WorkPhaseRows["items"]; scan: TurnOutlineScan }>(undefined);
  const turnScan = useMemo(() => {
    const prior = turnScanCache.current;
    const resume = prior && isRecordedTranscriptAppend(prior.items, transcriptRenderItems) ? prior.scan : undefined;
    return { items: transcriptRenderItems, scan: scanTurnOutline(transcriptRenderItems, rows, resume) };
  }, [rows, transcriptRenderItems]);
  useLayoutEffect(() => { turnScanCache.current = turnScan; }, [turnScan]);
  const committedTurnOutline = useRef<readonly TurnOutlineItem[]>(undefined);
  // Keyed on the scan's arrays, not the scan: an append that changes no turn
  // keeps them, and must not cost a pass over every turn.
  const { turns: scannedTurns, failed: scannedFailures } = turnScan.scan;
  const turnOutline = useMemo(
    () => stabilizeTurnOutline(committedTurnOutline.current, finalizeTurnOutline(
      { turns: scannedTurns, failed: scannedFailures },
      { activeTurnId: props.activeTurnId, failedTurnIds, waitingOnOperator },
    )),
    [failedTurnIds, props.activeTurnId, scannedFailures, scannedTurns, waitingOnOperator],
  );
  useLayoutEffect(() => { committedTurnOutline.current = turnOutline; }, [turnOutline]);
  const rowPositions = rowSnapshot.positions;
  const rowIndexOf = useEventCallback((rowId: string) => {
    const index = rowPositions.get(rowId);
    return index !== undefined && index < rows.length ? index : undefined;
  });
  const renderRow = useCallback((index: number) => {
    const item = transcriptRenderItems[index]!;
    const { id: readingRowId, turnId, turnTime } = rows[index]!;
    const toggleDescriptor =
      item.type === "workPhaseGroup"
        ? workPhaseGroupDescriptors.get(item.id) ?? item
        : undefined;
    const body =
      item.type === "workPhaseGroup" ? (
        <TranscriptWorkPhaseGroup
          active={item.active}
          activeLabelSuffix={item.activeLabelSuffix}
          activeStartedAt={item.activeStartedAt}
          activeVerb={item.activeVerb}
          applications={props.applications}
          collapsible={item.collapsible}
          directoryPaths={stableDirectoryPaths}
          desktopApi={props.desktopApi}
          entries={item.entries}
          expanded={isWorkPhaseGroupExpanded(toggleDescriptor!, expandedCommentaryGroupIds)}
          expandedActivityIds={controlledExpandedActivityIds}
          expandedReasoningIds={expandedReasoningIds}
          fileViewerContext={props.fileViewerContext}
          label={item.label}
          parentThreadId={props.parentThreadId ?? ""}
          parentThreadBackend={props.parentThreadBackend}
          skills={skills}
          subAgents={props.subAgents}
          threadLinkSource={props.threadLinkSource}
          toggleKey={workPhaseGroupToggleKey(toggleDescriptor!)}
          onActivityExpandedChange={setActivityExpanded}
          onReasoningExpandedChange={setReasoningExpanded}
          onOpenImage={props.onOpenImage}
          onToggle={toggleCommentaryGroup}
        />
      ) : item.type === "turnArtifacts" ? (
        <>
          <TranscriptTurnArtifacts
            artifacts={item.artifacts}
            desktopApi={props.desktopApi}
            onOpenInDetails={props.onOpenArtifactsInDetails}
          />
          {item.outputFiles?.length ? (
            <TranscriptTurnOutputFiles
              files={item.outputFiles}
              desktopApi={props.desktopApi}
              onOpenInDetails={props.onOpenArtifactsInDetails}
            />
          ) : null}
        </>
      ) : isRewindMarkerEntry(item.entry) && item.entry.type === "activity" ? (
        <TranscriptRewindMarker
          label={item.entry.summary}
          undo={rewindUndo && undoableRewind
            && item.entry.id === `${REWIND_MARKER_ENTRY_PREFIX}${undoableRewind}`
            ? {
                busy: rewindUndo.busyId === undoableRewind,
                disabledReason: rewindUndo.disabledReason,
                onUndo: () => rewindUndo.onUndo(undoableRewind),
              }
            : undefined}
        />
      ) : isLaunchedTodoEntry(item.entry)
        && launchedRecordById.has(launchedTodoIdFromEntry(item.entry) ?? "") ? (
        <TranscriptLaunchedTodo
          applications={props.applications}
          desktopApi={props.desktopApi}
          directoryPaths={stableDirectoryPaths}
          fileViewerContext={props.fileViewerContext}
          record={launchedRecordById.get(launchedTodoIdFromEntry(item.entry)!)!}
          skills={skills}
          threadLinkSource={props.threadLinkSource}
          onOpenStartedThread={onOpenStartedThread}
        />
      ) : item.entry.type === "activity" ? (
        <TranscriptActivity
          applications={props.applications}
          directoryPaths={stableDirectoryPaths}
          desktopApi={props.desktopApi}
          entry={item.entry}
          expanded={controlledExpandedActivityIds?.has(item.entry.id)}
          fileViewerContext={props.fileViewerContext}
          onExpandedChange={setActivityExpanded}
          onOpenImage={props.onOpenImage}
          skills={skills}
          threadLinkSource={transcriptEntryLinkSource(item.entry.id, props.threadLinkSource, pendingLinkSource)}
        />
      ) : item.entry.type === "plan" ? (
        <TranscriptPlan
          applications={props.applications}
          desktopApi={props.desktopApi}
          directoryPaths={stableDirectoryPaths}
          entry={item.entry}
          fileViewerContext={props.fileViewerContext}
          review={planReviewFor(item.entry)}
          feedbackDrafts={planFeedbackDrafts}
          onSave={props.planReview?.onSave}
          threadLinkSource={transcriptEntryLinkSource(item.entry.id, props.threadLinkSource, pendingLinkSource)}
        />
      ) : item.entry.type === "reasoning" ? (
        <TranscriptReasoning
          applications={props.applications}
          desktopApi={props.desktopApi}
          directoryPaths={stableDirectoryPaths}
          entry={item.entry}
          expanded={expandedReasoningIds.has(item.entry.id)}
          fileViewerContext={props.fileViewerContext}
          instanceId={props.threadLinkSource?.instanceId}
          onExpandedChange={setReasoningExpanded}
          skills={skills}
          threadLinkSource={transcriptEntryLinkSource(item.entry.id, props.threadLinkSource, pendingLinkSource)}
        />
      ) : item.entry.type === "review" ? (
        <TranscriptReview
          applications={props.applications}
          directoryPaths={stableDirectoryPaths}
          desktopApi={props.desktopApi}
          entry={item.entry}
          parentThreadId={props.parentThreadId}
          parentThreadBackend={props.parentThreadBackend}
          fileViewerContext={props.fileViewerContext}
          threadLinkSource={transcriptEntryLinkSource(item.entry.id, props.threadLinkSource, pendingLinkSource)}
        />
      ) : (
        <TranscriptMessage
          applications={props.applications}
          desktopApi={props.desktopApi}
          directoryPaths={stableDirectoryPaths}
          message={item.entry}
          parentThreadId={props.parentThreadId ?? ""}
          parentThreadBackend={props.parentThreadBackend}
          fileViewerContext={props.fileViewerContext}
          skills={skills}
          subAgents={props.subAgents}
          threadLinkSource={transcriptEntryLinkSource(item.entry.id, props.threadLinkSource, pendingLinkSource)}
          onOpenImage={props.onOpenImage}
          asyncQuestionReplies={asyncQuestionReplies}
          asyncQuestionSentAnswers={props.sentAsyncQuestionAnswers}
          asyncQuestionsDismissed={props.dismissedAsyncQuestionMessageIds?.has(item.entry.id)}
          onAnswerAsyncQuestions={props.onAnswerAsyncQuestions}
          onAsyncQuestionsDismissedChange={props.onAsyncQuestionsDismissedChange}
          onRewind={
            rewindMessageIds?.has(item.entry.id)
              ? onOpenRewind
              : undefined
          }
          rewindDisabledReason={rewindDisabledReason}
          rewindOpen={openRewindMessageId === item.entry.id}
          {...forkMessageProps(item.entry, forkControlFor, onForkFromHere, forkBusyMessageId)}
        />
      );
    return (
      <div
        key={readingRowId}
        id={readingRowId}
        className="transcript-list__item"
        role="listitem"
        data-entry-id={
          item.type === "entry" ? item.entry.id : undefined
        }
        data-linked-message={
          item.type === "entry"
          && item.entry.id === highlightedMessageId
            ? "true"
            : undefined
        }
        data-turn-id={turnId || undefined}
        data-turn-time={
          typeof turnTime === "number" ? turnTime : undefined
        }
      >
        {readingRowId === unreadBoundaryRowId ? (
          // Inside the row, so a windowed transcript measures the row with
          // its line. The label is CSS content: find and copy skip it.
          <div className="transcript-new-divider" role="separator" aria-label="New since you last read" />
        ) : null}
        {body}
        {item.type === "entry"
        && item.entry.id === openRewindMessageId
          ? rewindConfirmation
          : null}
      </div>
    );
  }, [
    transcriptRenderItems, rows, workPhaseGroupDescriptors, highlightedMessageId,
    props.applications, stableDirectoryPaths, props.desktopApi, props.fileViewerContext,
    props.parentThreadId, props.parentThreadBackend, skills, props.subAgents, props.threadLinkSource,
    expandedCommentaryGroupIds, controlledExpandedActivityIds, expandedReasoningIds,
    setActivityExpanded, setReasoningExpanded, toggleCommentaryGroup,
    props.onOpenImage, props.onOpenArtifactsInDetails, pendingLinkSource, launchedRecordById, onOpenStartedThread,
    asyncQuestionReplies, props.sentAsyncQuestionAnswers, props.dismissedAsyncQuestionMessageIds,
    props.onAnswerAsyncQuestions, props.onAsyncQuestionsDismissedChange,
    undoableRewind, rewindUndo, rewindMessageIds, onOpenRewind, rewindDisabledReason,
    openRewindMessageId, rewindConfirmation, forkControlFor, onForkFromHere, forkBusyMessageId,
    unreadBoundaryRowId,
    planReviewFor, planFeedbackDrafts, props.planReview?.onSave,
  ]);
  const committedReadingRowIds = useRef<readonly string[]>([]);
  const captureSnapshot = useCallback((): ScrollSnapshot | undefined => {
    const container = scrollContainerRef.current;
    if (!container) {
      return undefined;
    }

    const firstMessageId =
      props.prependAnchorId ?? transcriptEntries[0]?.id;
    const lastMessageId = transcriptEntries[transcriptEntries.length - 1]?.id;
    const { scrollHeight, clientHeight, scrollTop } = container;
    const distanceFromBottom = Math.max(scrollHeight - clientHeight - scrollTop, 0);

    return {
      clientHeight,
      distanceFromBottom,
      entryCount: transcriptEntries.length,
      firstMessageId,
      lastMessageId,
      scrollHeight,
      scrollTop,
      threadId: props.threadId
    };
  }, [
    props.prependAnchorId,
    props.threadId,
    transcriptEntries,
  ]);

  const syncScrollState = useCallback((options?: SyncScrollStateOptions) => {
    let snapshot = captureSnapshot();
    const previousSnapshot = snapshotRef.current;
    const wasGluedToBottom = isGluedToBottomRef.current;
    const resized = snapshot && previousSnapshot && (
      snapshot.clientHeight !== previousSnapshot.clientHeight
      || snapshot.scrollHeight !== previousSnapshot.scrollHeight
    );

    if (options?.fromScrollEvent && snapshot && wasGluedToBottom
      && snapshot.distanceFromBottom > 0
      && (resized || heldAtLatestRef.current)) {
      const container = scrollContainerRef.current;
      if (!resized) holdRepinnedRef.current = true;
      if (container) {
        container.scrollTop = container.scrollHeight;
        snapshot = captureSnapshot();
      }
    }

    snapshotRef.current = snapshot;
    const isAtBottom = Boolean(snapshot && snapshot.distanceFromBottom <= BOTTOM_ROUNDING_PX);
    // Resize, hydration and our own anchor corrections can leave the reader
    // near the end or clamp them to it. Only actual scroll movement with
    // unchanged geometry can implicitly change their bottom-follow intent.
    if (options?.fromScrollEvent && !resized && snapshot && previousSnapshot
      && snapshot.scrollTop !== previousSnapshot.scrollTop) {
      isGluedToBottomRef.current = isAtBottom
        && (wasGluedToBottom || snapshot.scrollTop > previousSnapshot.scrollTop);
    }
    if (isGluedToBottomRef.current) {
      readingAnchor.clear();
    } else {
      const container = scrollContainerRef.current;
      if (container && snapshot && !options?.keepReadingAnchor) {
        readingAnchor.capture(
          container,
          committedReadingRowIds.current,
          wasGluedToBottom || snapshot.scrollTop !== previousSnapshot?.scrollTop
            || snapshot.threadId !== previousSnapshot?.threadId,
        );
      }
    }
    setHasContentBelow(Boolean(snapshot && !isAtBottom));
    setIsAtTop(Boolean(snapshot && snapshot.scrollTop <= 0));
    if (snapshot?.threadId) {
      savedViewportsRef.current.set(snapshot.threadId, {
        row: isGluedToBottomRef.current ? undefined : transcriptWindowIn(scrollContainerRef.current)?.capture(),
        distanceFromBottom: snapshot.distanceFromBottom,
        isGluedToBottom: isGluedToBottomRef.current,
        scrollTop: snapshot.scrollTop,
      });
    }
  }, [captureSnapshot, readingAnchor]);

  const onWindowCommit = useCallback((landingRemainder?: number) => {
    const container = scrollContainerRef.current;
    if (!container || isGluedToBottomRef.current || isSidebarResizing()) return;
    // A saved row's restore can land before this thread's first snapshot.
    // Later captures of the same block keep this baseline and its remainder.
    if (landingRemainder !== undefined) {
      readingAnchor.land(container, committedReadingRowIds.current, landingRemainder);
    }
    if (!snapshotRef.current || snapshotRef.current.threadId !== props.threadId) return;
    if (landingRemainder === undefined && !readingAnchor.restore(container)) {
      readingAnchor.capture(container, committedReadingRowIds.current, true);
    }
    // The native scroll event can precede the window commit. Save its newly
    // mounted anchor without replacing the parent's pre-prepend snapshot.
    const saved = props.threadId && savedViewportsRef.current.get(props.threadId);
    if (saved) saved.row = transcriptWindowIn(container)?.capture();
  }, [props.threadId, readingAnchor]);

  const scrollToBottom = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) {
      return;
    }

    // Mark glued BEFORE issuing the scroll command so the
    // ResizeObserver and onScroll callbacks that fire during /
    // immediately after the scroll treat any concurrent layout shift
    // as "stay pinned" rather than "user navigated away from the
    // bottom."
    isGluedToBottomRef.current = true;
    container.scrollTop = container.scrollHeight;
    syncScrollState();

    // If the transcript's scrollHeight grows between this layout commit
    // and the next paint (e.g. ThreadMarkdown finishing layout, a lazy
    // image committing its intrinsic height), re-anchor on the next
    // animation frame so the user lands at the actual latest message
    // rather than the latest message at the moment scrollToBottom was
    // first called.
    // Several commits and a ResizeObserver delivery can precede one paint.
    // Only the latest callback owns the follow-up; older callbacks would read
    // identical geometry and retain an obsolete transcript snapshot closure.
    if (bottomFollowFrameRef.current !== undefined) {
      cancelAnimationFrame(bottomFollowFrameRef.current);
    }
    bottomFollowFrameRef.current = requestAnimationFrame(() => {
      bottomFollowFrameRef.current = undefined;
      if (!isGluedToBottomRef.current) {
        return;
      }
      const liveContainer = scrollContainerRef.current;
      if (!liveContainer) {
        return;
      }
      const maxScrollTop = Math.max(
        liveContainer.scrollHeight - liveContainer.clientHeight,
        0
      );
      if (liveContainer.scrollTop < maxScrollTop) {
        liveContainer.scrollTop = liveContainer.scrollHeight;
        syncScrollState();
      }
    });
  }, [syncScrollState]);

  const releaseHold = useCallback(() => {
    heldAtLatestRef.current = false;
    if (holdFrameRef.current !== undefined) {
      cancelAnimationFrame(holdFrameRef.current);
      holdFrameRef.current = undefined;
    }
  }, []);

  const jumpToLatest = useCallback(() => {
    releaseHold();
    heldAtLatestRef.current = true;
    holdRepinnedRef.current = false;
    let quietFrames = 0;
    const watchHold = () => {
      holdFrameRef.current = requestAnimationFrame(() => {
        quietFrames = holdRepinnedRef.current ? 0 : quietFrames + 1;
        holdRepinnedRef.current = false;
        if (quietFrames >= HOLD_QUIET_FRAMES) {
          holdFrameRef.current = undefined;
          heldAtLatestRef.current = false;
          return;
        }
        watchHold();
      });
    };
    watchHold();
    scrollToBottom();
  }, [releaseHold, scrollToBottom]);

  useLayoutEffect(() => () => {
    releaseHold();
    if (bottomFollowFrameRef.current !== undefined) {
      cancelAnimationFrame(bottomFollowFrameRef.current);
      bottomFollowFrameRef.current = undefined;
    }
  }, [props.threadId, releaseHold]);

  // Any reader input ends the hold. Listen on the window in the capture phase:
  // after the button unmounts, focus and the next keystroke may be anywhere.
  useEffect(() => {
    const inputs = ["keydown", "pointerdown", "touchstart", "wheel"] as const;
    for (const input of inputs) {
      window.addEventListener(input, releaseHold, { capture: true, passive: true });
    }
    return () => {
      for (const input of inputs) {
        window.removeEventListener(input, releaseHold, { capture: true });
      }
    };
  }, [releaseHold]);

  const disableBottomGlue = useCallback(() => {
    isGluedToBottomRef.current = false;
    releaseHold();
    if (bottomFollowFrameRef.current !== undefined) {
      cancelAnimationFrame(bottomFollowFrameRef.current);
      bottomFollowFrameRef.current = undefined;
    }
    const snapshot = snapshotRef.current;
    if (snapshot?.threadId) {
      savedViewportsRef.current.set(snapshot.threadId, {
        row: transcriptWindowIn(scrollContainerRef.current)?.capture(),
        distanceFromBottom: snapshot.distanceFromBottom,
        isGluedToBottom: false,
        scrollTop: snapshot.scrollTop,
      });
    }
  }, [releaseHold]);

  // A jump from the turn outline. The prompt lands just below the top fade.
  // A windowed transcript mounts an unmeasured prompt first (`reveal` scrolls
  // to its estimated offset); the rows measured on the way can still move
  // it, so the landing is checked once more when the scroll settles.
  // At most one jump's landing check is pending. A newer jump, the reader's
  // own scrolling, or leaving the thread cancels it, so it never pulls the
  // pane back to a turn the reader has moved on from.
  const cancelTurnJumpSettleRef = useRef<() => void>(undefined);
  useLayoutEffect(() => () => {
    cancelTurnJumpSettleRef.current?.();
  }, [props.threadId]);
  const jumpToRow = useEventCallback((rowId: string, flashEntryId?: string) => {
    const container = scrollContainerRef.current;
    if (!container) return;
    cancelTurnJumpSettleRef.current?.();
    disableBottomGlue();
    readingAnchor.clear();
    const smooth = !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const landed = (row: HTMLElement) => {
      const offset = () =>
        transcriptItemBox(row).getBoundingClientRect().top
        - container.getBoundingClientRect().top
        - TURN_LANDING_INSET_PX;
      const inputs = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
      // `fallback` is read only when `cancel` runs, after it is assigned.
      const cancel = () => {
        container.removeEventListener("scrollend", settle);
        for (const input of inputs) container.removeEventListener(input, cancel, { capture: true });
        window.clearTimeout(fallback);
        if (cancelTurnJumpSettleRef.current === cancel) cancelTurnJumpSettleRef.current = undefined;
      };
      const settle = () => {
        cancel();
        if (!row.isConnected) return;
        const drift = offset();
        if (Math.abs(drift) > 1) container.scrollTop += drift;
      };
      container.addEventListener("scrollend", settle);
      for (const input of inputs) container.addEventListener(input, cancel, { capture: true, passive: true });
      const fallback = window.setTimeout(settle, TURN_JUMP_SETTLE_MS);
      cancelTurnJumpSettleRef.current = cancel;
      const top = container.scrollTop + offset();
      if (smooth && typeof container.scrollTo === "function") {
        container.scrollTo({ top, behavior: "smooth" });
      } else {
        container.scrollTop = top;
      }
      // The same brief ring a linked message gets, so the eye finds the
      // prompt it landed on.
      if (flashEntryId) setHighlightedMessageId(flashEntryId);
    };
    const navigation = transcriptWindowIn(container);
    if (navigation?.rows.some(row => row.id === rowId)) {
      navigation.reveal(rowId, landed);
      return;
    }
    const row = container.ownerDocument.getElementById(rowId);
    if (row && container.contains(row)) landed(row);
  });
  const jumpToTurn = useEventCallback((turn: TurnOutlineItem) => jumpToRow(turn.rowId, turn.entryId));
  const jumpToNewLine = useEventCallback((rowId: string) => jumpToRow(rowId));

  // Previous/next turn keys (Settings → Keyboard). Only the open thread's
  // transcript answers them; a sub-agent or Star Map transcript does not.
  const stepTurn = useEventCallback((direction: "previous" | "next") => {
    const container = scrollContainerRef.current;
    if (!container || turnOutline.length === 0) return false;
    const position = readReadingPosition(container, committedReadingRowIds.current, rowIndexOf);
    const current = selectCurrentTurn(turnOutline.map(turn => turn.rowIndex), position.reading, position.atBottom);
    const promptTop = current === undefined ? undefined : mountedRowOffset(container, turnOutline[current]!.rowId);
    const target = stepTurnIndex({
      current,
      count: turnOutline.length,
      direction,
      // An unmounted prompt of the turn in view is far above the pane.
      promptAbove: promptTop === undefined || promptTop < TURN_LANDING_INSET_PX - 4,
    });
    if (target === undefined) return false;
    jumpToTurn(turnOutline[target]!);
    return true;
  });
  const turnKeysEnabled = props.prContextThread !== undefined;
  useEffect(() => {
    if (!turnKeysEnabled) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const inTextField = isEditableTarget(event);
      const direction = keydownMatchesAction(event, "navigation.previous_turn", inTextField)
        ? "previous"
        : keydownMatchesAction(event, "navigation.next_turn", inTextField)
          ? "next"
          : undefined;
      if (!direction || threadHotkeyFocusContext(event) === "blocked") return;
      if (stepTurn(direction)) event.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [stepTurn, turnKeysEnabled]);

  useEffect(() => {
    if (!highlightedMessageId) {
      return undefined;
    }
    const timeout = window.setTimeout(() => {
      setHighlightedMessageId((current) =>
        current === highlightedMessageId ? undefined : current,
      );
    }, 2_400);
    return () => {
      window.clearTimeout(timeout);
    };
  }, [highlightedMessageId]);

  // Cap automatic history hydration even if the owner keeps returning
  // different cursors for an absent turn. Permit explicit further paging.
  const turnLookup = useRef<{ request: string; cursors: Set<string> } | undefined>(undefined);
  const [turnMiss, setTurnMiss] = useState<string>();
  const turnRequest = linkedTurnId && JSON.stringify([threadScope, linkedMessageRequestKey, linkedTurnId]);
  useEffect(() => {
    if (!turnRequest || linkedMessageId || loading || loadingMore) return;
    if (turnLookup.current?.request !== turnRequest) {
      turnLookup.current = { request: turnRequest, cursors: new Set() };
    }
    const { cursors } = turnLookup.current;
    const hidden = props.pagination?.localHiddenCount;
    const cursor = hidden ? "local:" + hidden : props.pagination?.previousCursor && "server:" + props.pagination.previousCursor;
    if (explicitGap || !canLoadOlder || !cursor || cursors.size >= 5 || cursors.has(cursor)) {
      if (!olderPageRequestPendingRef.current) setTurnMiss(turnRequest);
      return;
    }
    if (requestOlderPage()) cursors.add(cursor);
  }, [turnRequest, linkedMessageId, loading, loadingMore, canLoadOlder, explicitGap, props.pagination?.previousCursor,
    props.pagination?.localHiddenCount,
    requestOlderPage, olderPageRequestSettledKey]);

  useEffect(() => {
    const messageId = linkedMessageId;
    if (!messageId) {
      return;
    }
    const requestKey = JSON.stringify([threadScope, linkedMessageRequestKey ?? 0, messageId]);
    if (handledLinkedMessageRequestRef.current === requestKey) {
      return;
    }
    const landed = (target: HTMLElement) => {
      handledLinkedMessageRequestRef.current = requestKey;
      linkedMessageHistoryRequestRef.current = undefined;
      disableBottomGlue();
      readingAnchor.clear();
      transcriptItemBox(target).scrollIntoView({ behavior: "smooth", block: "center" });
      setRevealedMessage({ scope: threadScope, id: messageId });
      setHighlightedMessageId(messageId);
      onLinkedMessageHandled?.();
    };
    const window = transcriptWindowIn(scrollContainerRef.current);
    const row = window?.rows.find(candidate => candidate.entryId === messageId);
    if (window && row) {
      window.reveal(row.id, landed);
      return;
    }
    const target = [...(scrollContentRef.current?.querySelectorAll<HTMLElement>(
      "[data-entry-id]",
    ) ?? [])].find(entry => entry.dataset.entryId === messageId);
    if (target) {
      landed(target);
      return;
    }
    if (
      props.pagination?.hasPreviousPage
      && !explicitGap
      && !loading
      && !loadingMore
    ) {
      const historyRequestKey = [
        requestKey,
        props.pagination.previousCursor ?? "",
        props.entries[0]?.id ?? "",
      ].join(":");
      if (linkedMessageHistoryRequestRef.current !== historyRequestKey) {
        linkedMessageHistoryRequestRef.current = historyRequestKey;
        requestOlderPage();
      }
    }
  }, [
    disableBottomGlue,
    props.entries,
    threadScope,
    linkedMessageId,
    linkedMessageRequestKey,
    loading,
    loadingMore,
    onLinkedMessageHandled,
    explicitGap,
    props.pagination?.hasPreviousPage,
    props.pagination?.previousCursor,
    readingAnchor,
    requestOlderPage,
  ]);

  useEffect(() => {
    if (typeof props.reglueRequestKey !== "number" || props.reglueRequestKey <= 0) {
      return;
    }
    if (appliedReglueRequestKeyRef.current === props.reglueRequestKey) {
      return;
    }

    appliedReglueRequestKeyRef.current = props.reglueRequestKey;
    jumpToLatest();
  }, [jumpToLatest, props.reglueRequestKey]);

  const onViewportChange = props.onViewportChange;
  const viewportThreadId = props.threadId;
  useEffect(() => {
    const savedViewports = savedViewportsRef.current;
    return () => {
      if (!viewportThreadId) {
        onViewportChange?.(undefined);
        return;
      }

      const viewport = savedViewports.get(viewportThreadId);
      onViewportChange?.(viewport);
    };
  }, [onViewportChange, viewportThreadId]);

  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || !hasTranscriptContent) {
      snapshotRef.current = undefined;
      isGluedToBottomRef.current = true;
      readingAnchor.clear();
      setHasContentBelow(false);
      setIsAtTop(true);
      return;
    }

    const previousSnapshot = snapshotRef.current;
    const restoredViewport =
      props.restoredViewport ??
      (props.threadId ? savedViewportsRef.current.get(props.threadId) : undefined);
    const firstMessageId =
      props.prependAnchorId ?? transcriptEntries[0]?.id;
    const lastMessageId = transcriptEntries[transcriptEntries.length - 1]?.id;
    const hasPrependedMessages = Boolean(
      previousSnapshot &&
        previousSnapshot.threadId === props.threadId &&
        previousSnapshot.lastMessageId === lastMessageId &&
        previousSnapshot.firstMessageId !== firstMessageId &&
        transcriptEntries.length > previousSnapshot.entryCount
    );
    if (!previousSnapshot || previousSnapshot.threadId !== props.threadId) {
      if (restoredViewport) {
        const shouldRestoreBottom =
          restoredViewport.isGluedToBottom ??
          restoredViewport.distanceFromBottom <= LEGACY_BOTTOM_THRESHOLD_PX;
        if (shouldRestoreBottom) {
          scrollToBottom();
        } else {
          isGluedToBottomRef.current = false;
          const restored = restoredViewport.row && transcriptWindowIn(container)?.restore(restoredViewport.row);
          if (!restored) {
            container.scrollTop = Math.min(
              Math.max(0, restoredViewport.scrollTop),
              Math.max(container.scrollHeight - container.clientHeight, 0),
            );
          }
          syncScrollState();
        }
        return;
      }

      scrollToBottom();
      return;
    }
    if (isGluedToBottomRef.current) {
      scrollToBottom();
      return;
    }

    const keptReadingAnchor = readingAnchor.restore(container);
    if (hasPrependedMessages && !keptReadingAnchor) {
      const heightDelta = container.scrollHeight - previousSnapshot.scrollHeight;
      container.scrollTop = previousSnapshot.scrollTop + heightDelta;
    }
    syncScrollState({ keepReadingAnchor: keptReadingAnchor });
  }, [
    hasTranscriptContent,
    props.pendingRequest,
    props.pendingMcpInteraction,
    props.pendingUserInput,
    props.pendingStatusText,
    waitingForTimer,
    props.prependAnchorId,
    props.runningTurnUsageText,
    props.restoredViewport,
    props.threadId,
    readingAnchor,
    scrollToBottom,
    syncScrollState,
    pendingAssistantPreview,
    transcriptEntries,
    visibleItemCount,
  ]);

  useEffect(() => {
    requestOlderPageIfUnderflowing();
  }, [
    olderPageRequestSettledKey,
    requestOlderPageIfUnderflowing,
    transcriptEntries,
  ]);

  // Content updates change these callbacks. Keep the native subscription tied
  // to the DOM lifetime: reconnecting ResizeObserver requests another initial
  // notification even when the observed elements have not changed size.
  const resizeActionsRef = useRef({
    requestOlderPageIfUnderflowing,
    scrollToBottom,
    syncScrollState,
  });
  useLayoutEffect(() => {
    resizeActionsRef.current = {
      requestOlderPageIfUnderflowing,
      scrollToBottom,
      syncScrollState,
    };
  }, [requestOlderPageIfUnderflowing, scrollToBottom, syncScrollState]);
  const hasRemoteHistoryGap = Boolean(
    windowedHistory && (canLoadOlder || (windowedHistory.deferred && props.onLoadDetails)),
  );
  const hasScrollContainer = hasTranscriptContent || hasPendingContent || hasRemoteHistoryGap;

  useEffect(() => {
    const content = scrollContentRef.current;
    const container = scrollContainerRef.current;
    if (!content || !container || typeof ResizeObserver === "undefined") {
      return undefined;
    }

    const syncAfterLayout = () => {
      const { scrollToBottom, syncScrollState, requestOlderPageIfUnderflowing } = resizeActionsRef.current;
      if (isGluedToBottomRef.current) {
        scrollToBottom();
      } else {
        syncScrollState({ keepReadingAnchor: readingAnchor.restore(container) });
      }
      requestOlderPageIfUnderflowing();
    };
    const lastBlockSizes = new WeakMap<Element, number>();
    const observer = new ResizeObserver((entries) => {
      let blockChanged = !entries || entries.length === 0;
      if (entries && entries.length > 0) {
        let hadInitialObservation = false;
        for (const entry of entries) {
          const blockSize = entry.borderBoxSize?.[0]?.blockSize
            ?? entry.contentBoxSize?.[0]?.blockSize;
          if (blockSize === undefined) {
            blockChanged = true;
            continue;
          }
          const prev = lastBlockSizes.get(entry.target);
          if (prev !== blockSize) {
            lastBlockSizes.set(entry.target, blockSize);
            if (prev !== undefined) {
              blockChanged = true;
            } else {
              hadInitialObservation = true;
            }
          }
        }
        // Keep lastBlockSizes current during sidebar drags, then defer
        // scroll/render sync until the drag ends (subscribeSidebarResizing).
        if (isSidebarResizing()) {
          return;
        }
        if (!blockChanged && hadInitialObservation) {
          const snap = snapshotRef.current;
          if (
            snap === undefined
            || container.clientHeight !== snap.clientHeight
            || container.scrollHeight !== snap.scrollHeight
          ) {
            blockChanged = true;
          }
        }
        if (!blockChanged) {
          return;
        }
      } else if (isSidebarResizing()) {
        return;
      }
      syncAfterLayout();
    });
    observer.observe(content);
    observer.observe(container);
    const stopWatchingBlocks = readingAnchor.watchBlocks(content);

    // A decode can redistribute height between wrapped image lines without
    // resizing the content box. Check the same anchor for these loads too.
    let imageLayoutFrame: number | undefined;
    const onImageSettled = (event: Event) => {
      if (isGluedToBottomRef.current || imageLayoutFrame !== undefined
        || !(event.target instanceof HTMLImageElement)) return;
      imageLayoutFrame = requestAnimationFrame(() => {
        imageLayoutFrame = undefined;
        if (!isSidebarResizing()) syncAfterLayout();
      });
    };
    content.addEventListener("load", onImageSettled, true);
    content.addEventListener("error", onImageSettled, true);
    return () => {
      observer.disconnect();
      stopWatchingBlocks();
      content.removeEventListener("load", onImageSettled, true);
      content.removeEventListener("error", onImageSettled, true);
      if (imageLayoutFrame !== undefined) cancelAnimationFrame(imageLayoutFrame);
    };
  }, [hasScrollContainer, readingAnchor]);

  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) {
      return undefined;
    }
    return registerTranscriptBottomGlueDetacher(container, () => {
      disableBottomGlue();
      readingAnchor.clear();
    });
  }, [disableBottomGlue, hasScrollContainer, readingAnchor]);

  // A disclosure the operator clicks stays where it was clicked, whether it
  // was pinned to the top of the pane or was the last row of a transcript
  // following its bottom.
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) {
      return undefined;
    }
    return installDisclosureAnchor(container, () => {
      disableBottomGlue();
      readingAnchor.clear();
    });
  }, [disableBottomGlue, hasScrollContainer, readingAnchor]);

  // When a sidebar drag ends, the pane has settled at its final width but the
  // ResizeObserver/onScroll handlers were paused throughout — re-sync the
  // scroll state once so glue-to-bottom and the scroll-edge fades are correct.
  useEffect(() => {
    return subscribeSidebarResizing((active) => {
      if (active) {
        return;
      }
      if (isGluedToBottomRef.current) {
        scrollToBottom();
      } else {
        const container = scrollContainerRef.current;
        syncScrollState({ keepReadingAnchor: container ? readingAnchor.restore(container) : false });
      }
    });
  }, [readingAnchor, scrollToBottom, syncScrollState]);

  if (props.loading && !hasTranscriptContent && !hasPendingContent) {
    return (
      <TranscriptPlaceholderFrame>
        <TranscriptLoadingState
          key={props.loadingKey}
          source={props.loadingSourceLabel
            ?? (props.parentThreadBackend ? localTranscriptSourceLabel(props.parentThreadBackend) : undefined)}
          onRetry={props.onRetryLoad}
        />
      </TranscriptPlaceholderFrame>
    );
  }

  if (props.error && !hasTranscriptContent && !hasPendingContent) {
    return <TranscriptError desktopApi={props.desktopApi} text={props.error} />;
  }

  if (!hasTranscriptContent && !hasPendingContent && !hasRemoteHistoryGap) {
    return (
      <TranscriptPlaceholderFrame>
        <p className="transcript-empty">No thread history yet.</p>
      </TranscriptPlaceholderFrame>
    );
  }

  const content = (
    <div
      className="transcript-list"
      // Issue #240: scroll-edge fades. The fade gradients are always
      // mounted (so they can transition on opacity) but read these
      // attributes to decide whether to render visibly.
      //   - `data-fade-top="hidden"` when the scroll is at the very
      //     top (no content above, nothing to fade in from)
      //   - `data-fade-bottom="hidden"` when pinned to the bottom (no
      //     content below)
      data-fade-top={isAtTop ? "hidden" : "visible"}
      data-fade-bottom={hasContentBelow ? "visible" : "hidden"}
    >
      {props.error ? <TranscriptError desktopApi={props.desktopApi} text={props.error} /> : null}

      <div
        ref={scrollContainerRef}
        className="transcript-list__items"
        role="list"
        tabIndex={0}
        onFocus={(event) => {
          // A click focuses the scroller without :focus-visible, and Chromium
          // promotes it on the next keystroke, which ringed the whole pane.
          // Record how focus arrived so app.css rings only a keyboard arrival.
          if (event.target !== event.currentTarget) return;
          event.currentTarget.dataset.focusOrigin =
            event.currentTarget.matches(":focus-visible") ? "keyboard" : "pointer";
        }}
        onPointerDown={(event) => {
          // A click in the pane already holding keyboard focus hands it back
          // to the pointer; the next keyboard arrival resets it in onFocus.
          event.currentTarget.dataset.focusOrigin = "pointer";
          const container = event.currentTarget;
          const rect = container.getBoundingClientRect();
          // Classic scrollbars sit past clientWidth; macOS overlay scrollbars
          // sit inside the rightmost gutter of the scroller itself.
          if (
            event.clientX >= rect.left + container.clientWidth
            || (event.target === container && event.clientX >= rect.right - 16)
          ) {
            disableBottomGlue();
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "End" && !event.shiftKey) {
            if (event.target !== event.currentTarget) return;
            // Layout can already have clamped the viewport to the bottom,
            // so a deliberate End press may produce no scroll event.
            event.preventDefault();
            jumpToLatest();
          } else if (["ArrowUp", "PageUp", "Home"].includes(event.key)) {
            const target = event.target;
            if (
              target instanceof HTMLElement
              && target !== event.currentTarget
              && target.closest("input, textarea, select, [contenteditable='true'], [role='menu'], [role='listbox']")
            ) {
              return;
            }
            disableBottomGlue();
          }
        }}
        onTouchMove={disableBottomGlue}
        onWheel={(event) => {
          if (event.deltaY < 0) {
            disableBottomGlue();
          }
          if (explicitGap) {
            const step = stepRemoteTopBumpWheel(remoteTopBumpRef.current, {
              deltaY: event.deltaY,
              deltaX: event.deltaX,
              ctrlKey: event.ctrlKey,
              scrollTop: event.currentTarget.scrollTop,
              nestedCanScrollUp: canNestedAncestorScrollUp(event.target, event.currentTarget),
              canLoadOlder: canRequestOlderPage(),
              now: Date.now(),
            });
            remoteTopBumpRef.current = step.state;
            if (step.triggerLoadOlder) {
              clearRemoteTopBumpTimer();
              setRemoteTopBumpArmed(false);
              requestOlderPage();
            } else if (step.armed) {
              setRemoteTopBumpArmed(true);
              clearRemoteTopBumpTimer();
              remoteTopBumpTimerRef.current = window.setTimeout(() => {
                remoteTopBumpTimerRef.current = undefined;
                remoteTopBumpRef.current = INITIAL_REMOTE_TOP_BUMP_STATE;
                setRemoteTopBumpArmed(false);
              }, REMOTE_TOP_BUMP_ARM_WINDOW_MS);
            } else if (step.state.phase === "idle") {
              clearRemoteTopBumpTimer();
              setRemoteTopBumpArmed(false);
            }
          } else if (
            event.deltaY < 0
            && canRequestOlderPage()
            && event.currentTarget.scrollTop <= LOAD_OLDER_THRESHOLD_PX
          ) {
            requestOlderPage();
          }
        }}
        onScroll={(event) => {
          // A sidebar drag can shift scrollTop via reflow/scroll-anchoring;
          // those aren't real navigations, so skip the re-sync until the drag
          // ends (the user can't scroll while holding the resize handle).
          if (isSidebarResizing()) {
            return;
          }
          if (!isGluedToBottomRef.current) readingAnchor.restore(event.currentTarget);
          syncScrollState({ fromScrollEvent: true });
          if (
            explicitGap
            && event.currentTarget.scrollTop > REMOTE_TOP_BUMP_EDGE_PX
            && remoteTopBumpRef.current.phase !== "idle"
          ) {
            resetRemoteTopBump();
          }
          if (!explicitGap && canRequestOlderPage() && event.currentTarget.scrollTop <= LOAD_OLDER_THRESHOLD_PX) {
            requestOlderPage();
          }
        }}
      >
        {windowedHistory && (canLoadOlder || (windowedHistory.deferred && props.onLoadDetails)) && (
          <div
            className="transcript-list__gaps"
            data-bump-armed={remoteTopBumpArmed ? "true" : undefined}
            role="listitem"
          >
            {canLoadOlder && (
              <button
                className={
                  remoteTopBumpArmed
                    ? "transcript-list__gap-action transcript-list__gap-action--armed"
                    : "transcript-list__gap-action"
                }
                type="button"
                disabled={loading || loadingMore}
                title="Scroll up twice at the top or click to load earlier history"
                onClick={() => {
                  resetRemoteTopBump();
                  disableBottomGlue();
                  scrollContainerRef.current?.focus({ preventScroll: true });
                  requestOlderPage();
                }}
              >
                {loadingMore
                  ? "Loading earlier…"
                  : remoteTopBumpArmed
                    ? "Scroll up again to load earlier"
                    : "Load earlier"}
              </button>
            )}
            {canLoadOlder && windowedHistory.deferred && props.onLoadDetails && (
              <span className="transcript-list__gap-separator" aria-hidden="true">·</span>
            )}
            {windowedHistory.deferred && props.onLoadDetails && (
              <button
                className="transcript-list__gap-action"
                type="button"
                disabled={loading || loadingMore}
                title="Read recent turns with activities and attachments"
                onClick={() => {
                  scrollContainerRef.current?.focus({ preventScroll: true });
                  void props.onLoadDetails?.();
                }}
              >
                Load details
              </button>
            )}
          </div>
        )}
        {/*
          role="presentation" on the inner scroll wrapper removes it
          from the accessibility tree, letting the role="listitem"
          entries below appear as direct owned children of the
          role="list" scroll container above — which is what axe's
          aria-required-children rule looks for. Without this, the
          inner wrapper sits between the list role and its items in
          the a11y tree and the rule fails.
        */}
        <TranscriptVirtualRows
          contentRef={scrollContentRef}
          rows={rows}
          pendingRowIndex={pendingRowIndex}
          searchPresentation={searchPresentation}
          renderRow={renderRow}
          mountedIds={committedReadingRowIds}
          glued={isGluedToBottomRef}
          onWindowCommit={onWindowCommit}
        >
          {showPendingLine ? (
            /*
              The thinking line is a live region (role="status"), and
              role="status" is not a permitted owned child of the
              role="list" above — axe's aria-required-children fails the
              whole list when it sits here bare. The listitem wrapper is
              the same `display: contents` shim the entries use, so the
              pending element stays a direct flex child of
              .transcript-list__content for layout, keeps its position in
              the DOM (the `:has(...:last-child)` bottom-padding rule in
              app.css keys off the wrapper), and keeps announcing.
            */
            <div
              className="transcript-list__item transcript-list__pending-item"
              role="listitem"
            >
              {livePendingReasoning && props.pendingStatusText ? (
                <TranscriptReasoning
                  key={livePendingReasoning.id}
                  applications={props.applications}
                  desktopApi={props.desktopApi}
                  directoryPaths={stableDirectoryPaths}
                  entry={livePendingReasoning}
                  expanded={expandedReasoningIds.has(livePendingReasoning.id)}
                  fileViewerContext={props.fileViewerContext}
                  instanceId={props.threadLinkSource?.instanceId}
                  onExpandedChange={setReasoningExpanded}
                  pendingBar={{
                    statusText: props.pendingStatusText,
                    usageText: props.runningTurnUsageText,
                    remoteWork: props.pendingRemoteWork,
                  }}
                  skills={skills}
                  threadLinkSource={transcriptEntryLinkSource(
                    livePendingReasoning.id,
                    props.threadLinkSource,
                    pendingLinkSource,
                  )}
                />
              ) : (
                <div
                  className={`transcript-list__pending${
                    props.pendingRemoteWork ? " transcript-list__pending--remote" : ""
                  }`}
                  role="status"
                >
                  {waitingForTimer ? <ScheduledReturn schedule={scheduledReturn} /> : props.pendingStatusText ? (
                    <>
                      <ThinkingScanner />
                      <span>{props.pendingStatusText}</span>
                    </>
                  ) : null}
                  {props.runningTurnUsageText ? (
                    <span className="transcript-list__pending-usage">
                      {props.runningTurnUsageText}
                    </span>
                  ) : null}
                </div>
              )}
            </div>
          ) : null}
          {agentCommandsStatus ? (
            // Static on purpose: the turn is over, so no scanner and no live
            // region. The wrapper keeps the pending line's bottom-padding hook.
            <div
              className="transcript-list__item transcript-list__pending-item"
              role="listitem"
            >
              <div className="transcript-list__pending transcript-list__agent-commands">
                <span className="transcript-list__agent-commands-glyph" aria-hidden="true">&gt;_</span>
                <span className="transcript-list__agent-commands-text">
                  {agentCommandsStatus.command ? (
                    <>
                      <code className="transcript-list__agent-commands-command">
                        {agentCommandPreview(agentCommandsStatus.command).text}
                      </code>
                      {" "}
                      <span className="transcript-list__agent-commands-tail">is still running</span>
                    </>
                  ) : agentCommandsStatus.count === 1
                    ? "An agent command is still running"
                    : `${agentCommandsStatus.count} agent commands are still running`}
                </span>
                {props.onShowAgentCommands ? (
                  <button
                    className="transcript-list__agent-commands-link"
                    type="button"
                    onClick={props.onShowAgentCommands}
                  >
                    Actions
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
          {props.pendingUserInput ? (
            <PendingQuestionnaire
              // A new request gets a fresh card: screenshot errors and
              // preparing images belong to the request they came from.
              key={props.pendingUserInput.requestId}
              busy={props.pendingRequestBusy}
              desktopApi={props.desktopApi}
              threadLinkSource={props.threadLinkSource}
              imagesUnavailableReason={props.pendingUserInputImagesUnavailableReason}
              normalizeImageForUpload={props.desktopApi?.normalizeImageForUpload}
              state={props.pendingUserInput}
              onChange={(state) => {
                props.onPendingUserInputChange?.(state);
              }}
              onUpdate={props.onPendingUserInputUpdate}
              onSubmit={async (state) => {
                await props.onSubmitPendingUserInput?.(state);
              }}
            />
          ) : null}
          {props.pendingMcpInteraction ? (
            <PendingMcpInteraction
              busy={props.pendingRequestBusy}
              state={props.pendingMcpInteraction}
              onChange={(state) => {
                props.onPendingMcpInteractionChange?.(state);
              }}
              onSubmit={async (state, action, persist, remember, mergeMethod, projectGrant) => {
                await props.onSubmitPendingMcpInteraction?.(state, action, persist, remember, mergeMethod, projectGrant);
              }}
            />
          ) : null}
          {props.pendingRequest ? (
            <PendingApprovalCard
              actions={pendingRequestActions}
              applications={props.applications}
              busy={props.pendingRequestBusy}
              context={pendingApprovalContext}
              desktopApi={props.desktopApi}
              directoryPaths={stableDirectoryPaths}
              request={props.pendingRequest}
              threadLinkSource={props.threadLinkSource}
              onRespond={props.onRespondToPendingRequest}
            />
          ) : null}
        </TranscriptVirtualRows>
      </div>

      {/* Scroll-edge fade overlays (issue #240). Always rendered so
          they can opacity-transition; visibility driven by
          `data-fade-*` on the wrapper. */}
      <div
        aria-hidden="true"
        className="transcript-list__fade transcript-list__fade--top"
      />
      <div
        aria-hidden="true"
        className="transcript-list__fade transcript-list__fade--bottom"
      />

      {turnOutline.length >= TURN_OUTLINE_MIN_TURNS ? (
        <TranscriptTurnOutline
          turns={turnOutline}
          scrollContainerRef={scrollContainerRef}
          mountedRowIds={committedReadingRowIds}
          rowIndexOf={rowIndexOf}
          onJump={jumpToTurn}
        />
      ) : null}

      {unreadBoundaryRowId ? (
        <TranscriptNewLinePill
          rowId={unreadBoundaryRowId}
          scrollContainerRef={scrollContainerRef}
          mountedRowIds={committedReadingRowIds}
          rowIndexOf={rowIndexOf}
          onJump={jumpToNewLine}
        />
      ) : null}

      {hasContentBelow ? (
        <button
          className="button button--ghost transcript-list__scroll-bottom"
          type="button"
          aria-label="Jump to latest message"
          onClick={() => {
            jumpToLatest();
          }}
        >
          <span className="transcript-list__scroll-bottom-icon" aria-hidden="true" />
        </button>
      ) : null}
      {quoteTarget ? (
        <TranscriptQuotePopover scrollContainerRef={scrollContainerRef} onQuote={quoteTarget} />
      ) : null}
    </div>
  );
  return (
    <TranscriptPrContextProvider thread={props.prContextThread}>
      <ViewerQuestionDrafts.Provider value={questionDrafts}>
        <McpAppThread.Provider value={appThread}>
          <TranscriptResourceProvider read={props.desktopApi?.readResourceCheckouts} entries={props.entries} threadScope={threadScope}>
            {turnRequest && turnMiss === turnRequest && !linkedMessageId && <div role="status">
              {canLoadOlder ? "Linked turn hasn’t been found yet." : "Linked turn is unavailable."}
              {canLoadOlder && <button type="button" className="button button--secondary" disabled={loadingMore}
                onClick={() => {
                  if (requestOlderPage()) {
                    turnLookup.current = undefined;
                    setTurnMiss(undefined);
                  }
                }}>Search older turns</button>}
              <button type="button" className="button button--ghost" onClick={onLinkedMessageHandled}>Dismiss</button>
            </div>}
            <PendingMessageBody.Provider value={pendingAssistantPreview}>{content}</PendingMessageBody.Provider>
          </TranscriptResourceProvider>
        </McpAppThread.Provider>
      </ViewerQuestionDrafts.Provider>
    </TranscriptPrContextProvider>
  );
}
