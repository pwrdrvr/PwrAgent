import { supportsReviewNextStep } from "../composer/ReviewNextStepField";
import { useAccessReset } from "../composer/CyberAccess";
import { isRetiredDaybreakAlias, type CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import { codexProviderIdOfModel } from "@pwragent/shared/codex-model-providers";
import { codexSpeedOptions, codexSpeedSettings, selectedCodexSpeed, type CodexSpeed } from "@pwragent/shared/codex-speed";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  buildThreadIdentityKey,
  type NavigationLaunchpadFileAttachment,
  type NavigationLaunchpadImageAttachment,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { isCelestialIconId, type CelestialIconId } from "@pwragent/shared/contracts/celestial";
import { isRemoteFederationTarget } from "@pwragent/shared/contracts/federation";
import { transcriptDirectoryPaths } from "../../lib/transcript-directory-paths";
import {
  type AppServerThreadImagePart,
  type ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  createThreadArtifactsCollector,
  createThreadOutputFilesCollector,
  type ThreadArtifactsCollector,
} from "../thread-detail/thread-artifacts-collector";
import { supportsThreadOutputFiles } from "../thread-detail/thread-output-files";
import type { ChangesReveal, ChangesRevealSection } from "../thread-detail/context-panels/context-tab";
import { NATIVE_REVIEW_STEER_REFUSAL, type ReadQueuedTurnResponse } from "@pwragent/shared/contracts/agent";
import { CelestialIcon, PauseIcon, PencilIcon, TrashIcon } from "../../icons";
import {
  resolveProviderAccessControl,
  type ProviderAccessAcpOption,
} from "@pwragent/shared/provider-access-mode";
import { findModelOption } from "@pwragent/shared/model-context-variant";
import { isPendingTurnId } from "@pwragent/shared/turn-placeholder";
import { formatBackendLabel } from "../../lib/backend-label";
import { formatOwnerProviderLabel } from "../../lib/thread-provider-label";
import { buildDirectoryReferenceMarkdown } from "../../lib/directory-references";
import { hashReferenceThreadIdentity } from "../../lib/hash-references";
import { useThreadLinks, type ThreadLinkSource } from "../../lib/thread-links";
import { useBackendSummaries } from "../../lib/useBackendSummaries";
import { useExecutionModeSelection } from "../../lib/useExecutionModeSelection";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import {
  CompactComposer,
  type CompactComposerAccess,
  type CompactComposerAction,
  type CompactComposerDraftRestore,
  type CompactComposerModelSettings,
  type CompactComposerSettingsMenu,
} from "../composer/CompactComposer";
import { FAST_MODE_OFF, MODEL_DEFAULT_EFFORT, splitEffortChoices } from "../composer/model-settings-picker-model";
import {
  QueuedMessageInspector,
  QueuedMessagePreview,
  QueuedRowGrip,
  QueuedRowIconButton,
  QueuedRowPausedLabel,
  QueuedRowPositionLabel,
} from "../composer/QueuedMessageInspector";
import { formatQueuedMessagePreviewPlainText } from "../composer/queued-message-preview";
import {
  planQueuedTurnMove,
  queuedMoveAnchor,
  queuedReorderGroup,
  queuedTurnOwnerCanMove,
  requestOwnerQueuedTurnMove,
  settleQueuedTurnMove,
} from "../composer/queued-turn-move";
import {
  canPauseQueuedTurn,
  canResumeQueuedTurn,
  queuedTurnOwnerCanPause,
  setQueuedTurnPausedIn,
  withOwnerPause,
} from "../composer/queued-turn-pause";
import { TURN_NOT_IDENTIFIED } from "../composer/steer-shortcut";
import { useQueuedRowReorder } from "../composer/useQueuedRowReorder";
import { backendDrawsCommandChips } from "../composer/composer-command-chip";
import { restoreQueuedMessage } from "../composer/queued-message-content";
import { useOwnedComposerDraftStore } from "../composer/useOwnedComposerDraftStore";
import { useNavigationSelectedDetail } from "../../lib/useNavigationSelectedDetail";
import {
  navigationIdentityKey,
  navigationSelectionAuthorizesComposer,
} from "../../lib/navigation-query-state";
import { useIndependentQueueProjection } from "../../lib/useIndependentQueueProjection";
import { useComposerMentionSources } from "../composer/useComposerMentionSources";
import type { ComposerMentionSources } from "../composer/useComposerMentions";
import { ImageLightbox } from "../thread-detail/ImageLightbox";
import {
  collectThreadImageGallery,
  threadGalleryImageMatches,
} from "../thread-detail/thread-image-gallery";
import { TranscriptList } from "../thread-detail/TranscriptList";
import { useThreadLaunchedTodos } from "../thread-detail/useThreadLaunchedTodos";
import { TranscriptError } from "../thread-detail/TranscriptError";
import { ActiveSubAgentsStrip } from "../thread-detail/ActiveSubAgentsStrip";
import { ActiveDecisionBatchesStrip } from "../thread-detail/ActiveDecisionBatchesStrip";
import { useTranscriptWindow } from "../thread-detail/useTranscriptWindow";
import { usePendingRequestControls } from "../thread-detail/usePendingRequestControls";
import { collectEditedFileGroups } from "../thread-detail/edited-file-groups";
import { DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT } from "../../lib/thread-history-limits";
import type { DesktopApi } from "../../lib/desktop-api";
import { parseReviewCommand } from "../../../../shared/review-command";
import { readRendererFederationTarget } from "../../lib/federation-window";
import {
  agentEventMatchesThread,
  threadSummaryIdentityKey,
} from "../../lib/federated-thread-events";
import { isThreadRemoteWorkHere } from "../navigation/ThreadRowStatus";
import { useThreadSessionState } from "../../lib/useThreadSessionState";
import { useThreadSkills } from "../../lib/useThreadSkills";
import {
  buildThreadComposerScopeKey,
  createQueuedTurnId,
  type ComposerDraftStore,
  type ComposerQueuedTurnSnapshot,
} from "../composer/useComposerDraftStore";
import {
  clearStarMapCardContext,
  publishStarMapCardContext,
  useStarMapCardContextDemand,
} from "./star-map-card-context-store";
import {
  clampChatCardRect,
  resizeChatCardRect,
  type ChatCardRect,
} from "./star-map-chat-card-geometry";
import type { AlignmentGuide } from "./star-map-snapping";
import {
  StarMapReviewSetup,
  type StarMapReviewRequest,
} from "./StarMapReviewSetup";

export type StarMapChatCardProps = {
  cardKey: string;
  active?: boolean;
  composerDraftStore?: ComposerDraftStore;
  desktopApi?: DesktopApi;
  /** Owning instance's celestial mark, watermarked behind the header. */
  instanceIcon?: CelestialIconId;
  instanceLabel?: string;
  onClose: (cardKey: string) => void;
  /** Escape hatch into the full thread surface. */
  onOpenFull: (thread: NavigationThreadSummary) => void;
  /**
   * Report an ordinary reply only after start/steer has been accepted.
   * Attention keeps unread state until this signal arrives.
   */
  onUserRepliedToThread?: (
    thread: NavigationThreadSummary,
  ) => void | Promise<void>;
  /** Refresh the owning navigation feed after a monitor is stopped. */
  onRefreshNavigation?: () => Promise<void>;
  onRaise: (cardKey: string, persist?: boolean) => boolean | void;
  onRectChange: (cardKey: string, rect: ChatCardRect, userInitiated?: boolean) => void;
  onRectCommit?: (cardKey: string, rect: ChatCardRect) => void;
  resolveRect?: (
    rect: ChatCardRect,
    kind: "move" | "resize",
  ) => { rect: ChatCardRect; guides: AlignmentGuide[] };
  onGuidesChange?: (guides: AlignmentGuide[]) => void;
  /** Satellite cards, docked to this card and owned by the controller. */
  contextOpen?: boolean;
  terminalOpen?: boolean;
  onToggleContext: (cardKey: string) => void;
  onToggleTerminal: (cardKey: string) => void;
  rect: ChatCardRect;
  /**
   * Canvas scale. The card lives IN the map, so a pointer that travels N
   * screen pixels crosses N / scale canvas pixels — without this the card
   * outruns the cursor exactly the way a zoomed thread card used to.
   */
  scale: number;
  /** Canvas extent the card is kept inside, in canvas pixels. */
  bounds: { width: number; height: number };
  thread: NavigationThreadSummary;
  /** Stack position; the host owns the order, we only read our depth. */
  zIndex: number;
  pastedImageMaxPatches?: number;
  /** Settings -> General -> Reviews: whether a new review panel opens with Auto-fix on. */
  reviewAutoFixDefault?: boolean;
};

type DragState = {
  kind: "move" | "resize";
  moved: boolean;
  raised: boolean;
  pointerId: number;
  originX: number;
  originY: number;
  startRect: ChatCardRect;
  lastRect: ChatCardRect;
};

function queuedTurnPreview(queued: ComposerQueuedTurnSnapshot): string {
  if (queued.text.trim()) {
    return queued.text.trim();
  }
  const attachments = [
    ...queued.imageAttachments.map((attachment) => attachment.name),
    ...queued.fileAttachments.map((attachment) => attachment.label),
  ].filter(Boolean);
  return attachments.join(", ") || "Queued message";
}

/**
 * The composer, behind a memo boundary.
 *
 * The card re-renders once per streamed delta — Codex emits fixed 8 KiB
 * chunks at roughly 444 a second — because that is what the transcript is
 * for. The composer's own state almost never moves during a turn, so
 * dragging it through the same renders is pure waste, multiplied by every
 * card the map has open.
 *
 * The boundary lives here rather than inside `CompactComposer` because it
 * only pays off while this host keeps the props it passes referentially
 * stable, and those two facts should be reviewable together. Everything
 * below that feeds it is memoized or ref-read for exactly that reason.
 * `star-map-chat-card-render-cost.test.tsx` pins the result.
 */
const MemoizedCompactComposer = memo(CompactComposer);
const MemoizedActiveSubAgentsStrip = memo(ActiveSubAgentsStrip);
const MemoizedActiveDecisionBatchesStrip = memo(ActiveDecisionBatchesStrip);

/** Monotonic across every card this renderer mounts; see `data-card-mount`. */
let starMapCardMounts = 0;

/** The card reads the thread's configuration plus launched-thread markers. */
const STAR_MAP_CHAT_COLLECTIONS = ["launchedThreadLog"] as const;

/**
 * One chat card, anchored in the star map.
 *
 * The card owns its own thread session rather than borrowing App's single
 * mounted ThreadView: that is what lets several cards be open at once, and
 * it is also what makes remote threads work without pinning them. The
 * session hook derives the federation target from the thread summary it is
 * handed, so a card over a peer's thread reads and writes on that peer.
 */
export function StarMapChatCard(props: StarMapChatCardProps) {
  const {
    bounds,
    cardKey,
    desktopApi,
    onGuidesChange,
    onOpenFull,
    onRaise,
    onRectChange,
    onRectCommit,
    onUserRepliedToThread,
    rect,
    resolveRect,
    scale,
    thread,
  } = props;
  const dragRef = useRef<DragState | undefined>(undefined);
  // Read by callbacks that must not re-bind on every pointermove.
  const rectRef = useRef(rect);
  rectRef.current = rect;
  const [sendError, setSendError] = useState<string | undefined>(undefined);
  const [attachmentError, setAttachmentError] = useState<string | undefined>(
    undefined,
  );
  const [reviewSetupOpen, setReviewSetupOpen] = useState(false);
  const [reviewSubmitting, setReviewSubmitting] = useState(false);
  const [reviewError, setReviewError] = useState<string | undefined>(undefined);
  const [reviewComposerKey, setReviewComposerKey] = useState(0);
  // Where a mid-turn send actually landed. The operator cannot tell a steer
  // from a queue by looking at the transcript, and the answer differs by
  // backend, so the card says which one happened.
  const [sendNotice, setSendNotice] = useState<string | undefined>(undefined);
  const startRequestPendingRef = useRef(false);
  // A queued send shows in the transcript at once, as an optimistic message
  // that the thread's replay retires when the turn runs. A queued message
  // that is deleted or taken back to edit never runs, so its optimistic
  // copy has to be retired by hand. Keyed by queued-row id.
  const queuedOptimisticIdsRef = useRef(new Map<string, string>());
  // Rows with an Edit or Delete in flight. A second click would cancel an
  // entry the first already took and report it as no longer waiting. The
  // ref is the guard; the state only disables the row's buttons.
  const queuedRowActionIdsRef = useRef(new Set<string>());
  const [queuedRowActionIds, setQueuedRowActionIds] =
    useState<ReadonlySet<string>>(() => new Set());
  const [draftRestore, setDraftRestore] =
    useState<CompactComposerDraftRestore>();
  const onDraftRestoreApplied = useCallback((id: number) => {
    setDraftRestore((current) => current?.id === id ? undefined : current);
  }, []);
  const onAttachmentError = useCallback((message?: string): void => {
    setAttachmentError(message);
    if (message) {
      // One card-local feedback slot: the newest actionable problem wins.
      setSendError(undefined);
      setSendNotice(undefined);
    }
  }, []);
  // The card is draggable and clipped; a native `title` fights both, and
  // UI-THEME.md rules it out regardless.
  const barTooltip = useViewportTooltip({ className: "viewport-tooltip" });
  /* Which element the visible bar tooltip belongs to. A toggle re-labels
     its tooltip after the click (the pointer has not left the button, so
     a stale label would sit there offering the action just taken), and
     `update` writes to whatever is on screen — including a tooltip some
     OTHER control put there. Keyboard-activating a toggle while the
     pointer rests on the title used to rewrite the title's tooltip in
     place. Only the owner re-labels. */
  const barTooltipAnchorRef = useRef<HTMLElement | null>(null);
  const showBarTooltip = (target: HTMLElement, content: ReactNode): void => {
    barTooltipAnchorRef.current = target;
    barTooltip.show(target, content);
  };
  const hideBarTooltip = (): void => {
    barTooltipAnchorRef.current = null;
    barTooltip.hide();
  };
  const relabelBarTooltip = (owner: HTMLElement, content: ReactNode): void => {
    if (barTooltipAnchorRef.current === owner) {
      barTooltip.update(content);
    }
  };

  // Without a limit `readThread` returns the thread from its first message.
  // On a large thread that is the entire transcript — hundreds of MB over
  // the bridge before the card can paint. The main window has always asked
  // for the last few turns and scrolled back on demand; so does this.
  const session = useThreadSessionState({
    desktopApi,
    initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
    readReason: "star-map-card",
    suspended: props.active === false,
    thread,
  });
  const { pendingRequestError, transcriptControls } = usePendingRequestControls({
    desktopApi,
    thread,
    pendingRequest: session.pendingRequest,
    pendingUserInput: session.pendingUserInput,
    pendingMcpInteraction: session.pendingMcpInteraction,
    clearPendingRequest: session.clearPendingRequest,
    updatePendingUserInput: session.updatePendingUserInput,
    updatePendingMcpInteraction: session.updatePendingMcpInteraction,
  });
  // The session is a fresh object literal on every render of a hook that
  // re-renders per streamed delta, so any callback that closes over it
  // rebinds at streaming rate. `send` reads three of its members and needs
  // them current at call time, not at bind time — which is what a ref gives
  // — so it reads through here and depends on scalars instead.
  const sessionRef = useRef(session);
  sessionRef.current = session;
  // For callbacks and effects that need the latest summary without taking
  // the whole object as a dependency — the composer's memo boundary rests
  // on its props staying stable across snapshot refreshes.
  const threadRef = useRef(thread);
  threadRef.current = thread;

  // Cap what actually mounts. Same window the full thread view uses, so a
  // card over a long thread holds tens of entries rather than thousands.
  const transcriptWindow = useTranscriptWindow({
    entries: session.entries,
    limit: session.renderedTranscriptEntryLimit,
    onLimitChange: session.setRenderedTranscriptEntryLimit,
    onLoadOlder: session.loadOlder,
    pagination: session.response?.replay.pagination,
    // The canonical key, not a bare id: an ACP backend's kind ("acp:grok")
    // already contains a colon, so `${source}:${id}` is ambiguous and a
    // bare id is worse. Same key ThreadView keys its window by.
    threadKey: buildThreadIdentityKey(thread.source, thread.id),
  });

  const [expandedImage, setExpandedImage] = useState<AppServerThreadImagePart>();
  const threadImageGallery = useMemo(
    () => collectThreadImageGallery([
      ...session.entries,
      session.pendingAssistantMessage,
    ]),
    [session.entries, session.pendingAssistantMessage],
  );
  const expandedImageIndex = expandedImage
    ? threadImageGallery.findIndex((image) =>
        threadGalleryImageMatches(image, expandedImage)
      )
    : -1;

  // Backend capability belongs to the instance the thread lives on. Reduce
  // the target to its stable identity before rebuilding the object: every
  // navigation poll replaces `thread.federation.ref.target`, and handing that
  // fresh object to `useBackendSummaries` would eagerly describe the remote
  // backend again for every open card on every poll.
  const threadFederationTarget = thread.federation?.ref.target;
  const remoteInstanceId = useMemo(() => {
    const target = threadFederationTarget ?? readRendererFederationTarget();
    return target && isRemoteFederationTarget(target)
      ? target.instanceId
      : undefined;
  }, [threadFederationTarget]);
  const federationTarget = useMemo(
    () =>
      remoteInstanceId
        ? ({ scope: "remote", instanceId: remoteInstanceId } as const)
        : undefined,
    [remoteInstanceId],
  );
  // The owner's frame for the transcript's bare links, as the thread view's.
  const threadLinkSource = useMemo<ThreadLinkSource | undefined>(
    () =>
      remoteInstanceId
        ? { backend: thread.source, instanceId: remoteInstanceId }
        : undefined,
    [remoteInstanceId, thread.source],
  );
  const launchedTodos = useThreadLaunchedTodos({
    desktopApi,
    thread: props.active === false
      ? undefined
      : {
          backend: thread.source,
          threadId: thread.id,
          ...(federationTarget ? { federationTarget } : {}),
        },
    threadKey: threadSummaryIdentityKey(thread),
  });
  const composerScopeKey = buildThreadComposerScopeKey(thread.source, thread.id, federationTarget ?? { scope: "local" });
  // A selection in this card's transcript quotes into this card's draft.
  const quoteThreadKey = threadSummaryIdentityKey(thread);
  const ownedComposerDraftStore = useOwnedComposerDraftStore(
    props.composerDraftStore,
    composerScopeKey,
    { backend: thread.source, threadId: thread.id, target: federationTarget ?? { scope: "local" } },
  );
  const queueReadiness = useIndependentQueueProjection({
    composerDraftStore: ownedComposerDraftStore,
    desktopApi,
    selectedThread: props.active === false ? undefined : thread,
    federationTarget,
  });
  const selectedDetail = useNavigationSelectedDetail({
    collections: STAR_MAP_CHAT_COLLECTIONS,
    desktopApi,
    enabled: props.active !== false,
    ref: { backend: thread.source, threadId: thread.id, ownerInstanceId: remoteInstanceId },
    federationTarget,
  });
  const selectedConfiguration = selectedDetail.state?.detail?.thread;
  const { refresh: refreshSelectedDetail } = selectedDetail;
  const refreshSubAgentDetail = useCallback(async () => {
    await Promise.all([refreshSelectedDetail(), props.onRefreshNavigation?.()]);
  }, [refreshSelectedDetail, props.onRefreshNavigation]);
  // The queue term also covers an inactive card: `useIndependentQueueProjection`
  // is passed no thread when `props.active === false`, and reports `loading`
  // for a selection key it holds no state for.
  const composerReady = navigationSelectionAuthorizesComposer(selectedDetail.state)
    && queueReadiness.readiness === "ready";
  const composerReadinessRef = useRef(false);
  composerReadinessRef.current = composerReady;
  const configurationRef = useRef(selectedConfiguration);
  configurationRef.current = selectedConfiguration;
  // `detail:identity:unread` means the state carries no detail at all, which
  // `selectNavigationIdentity` produces in exactly two ways: this card
  // remounted (so the hook's retained state went with it), or the exact
  // identity it asks for changed. These two tell them apart — a mount counter
  // that survives neither, and the identity actually being requested.
  // A lazy `useState` initializer, not a ref assigned during render: the ref
  // form mutates module state from the render path, which React does not
  // permit. Only distinctness between mounts matters, so StrictMode's double
  // invocation is harmless.
  const [cardMount] = useState(() => ++starMapCardMounts);
  // The same key `selectNavigationIdentity` compares, not a restatement of
  // it: that comparison is what decides whether `detail` is carried across
  // a refresh, so a hand-rolled spelling could report "identity unchanged"
  // for a pair the hook treats as different (ACP thread ids contain colons).
  const requestedIdentity = navigationIdentityKey({
    backend: thread.source,
    threadId: thread.id,
    ownerInstanceId: remoteInstanceId,
  });

  // One expression for both the editor's `disabled` prop and the report
  // below. Computed separately, the report said nothing whenever review
  // state was the cause — the composer was dead and `data-composer-block`
  // was absent, which reads as "it believed the composer was live".
  const composerDisabled = !composerReady || reviewSetupOpen || reviewSubmitting;

  // Which term is withholding the composer, published for the E2E lanes.
  //
  // By the time this reaches the editor it is one boolean, and the editor
  // rejects a keystroke with nothing but "element is not editable". An
  // Electron trace carries no DOM snapshots to reconstruct the cause from, and
  // `readinessError` only surfaces the two terms that carry an error string —
  // an unresolved identity and a still-loading queue are both silent. Naming
  // the term costs one attribute and is the difference between a diagnosis and
  // a guess, which this failure has already cost two CI cycles of.
  const composerBlockReason = !composerDisabled
    ? undefined
    : !selectedDetail.state
      ? "detail:identity-unresolved"
      : selectedDetail.state.readiness === "failed"
        ? "detail:failed"
        : !selectedDetail.state.detail
          ? "detail:none"
          : selectedDetail.state.detail.identity !== "present"
            ? `detail:identity:${selectedDetail.state.detail.identity}`
            : queueReadiness.readiness !== "ready"
              ? `queue:${queueReadiness.readiness}`
              : reviewSetupOpen
                ? "review:setup-open"
                : "review:submitting";
  const readinessError = selectedDetail.state?.error ?? queueReadiness.error
    ?? (selectedDetail.state?.detail && selectedDetail.state.detail.identity !== "present"
      ? `This thread is ${selectedDetail.state.detail.identity}.`
      : undefined);

  const subscribeQueuedTurns = useCallback(
    (listener: () => void) =>
      ownedComposerDraftStore?.subscribeQueuedTurns(listener)
      ?? (() => undefined),
    [ownedComposerDraftStore],
  );
  const getQueuedTurnVersion = useCallback(
    () => ownedComposerDraftStore?.getQueuedTurnVersion() ?? 0,
    [ownedComposerDraftStore],
  );
  useSyncExternalStore(
    subscribeQueuedTurns,
    getQueuedTurnVersion,
  );
  const threadLinks = useThreadLinks();
  const queuedTurns =
    ownedComposerDraftStore?.getQueuedTurns(composerScopeKey) ?? [];
  const queuedReorderRows = useMemo(
    () => queuedTurns.map((queued) => ({
      id: queued.id,
      title: queued.title ?? formatQueuedMessagePreviewPlainText(queuedTurnPreview(queued), threadLinks),
      group: queuedReorderGroup(queued, Date.now(), queuedTurnOwnerCanMove(desktopApi, thread)),
      ...(queued.paused ? { paused: true } : {}),
    })),
    [queuedTurns, desktopApi, thread, threadLinks],
  );
  const queuedReorder = useQueuedRowReorder({
    rows: queuedReorderRows,
    onMove: (id, toIndex) => {
      const store = ownedComposerDraftStore;
      const scopeKey = composerScopeKey;
      const beforeId = queuedMoveAnchor(queuedTurns.map((queued) => queued.id), id, toIndex);
      const plan = store
        ? planQueuedTurnMove(store.getQueuedTurns(scopeKey), id, beforeId)
        : undefined;
      if (!store || !plan) return;
      store.setQueuedTurns(scopeKey, plan.next);
      setSendError(undefined);
      if (!plan.queueEntryId) return;
      void requestOwnerQueuedTurnMove({
        desktopApi,
        federationTarget,
        queueEntryId: plan.queueEntryId,
        beforeQueueEntryId: plan.beforeQueueEntryId,
        plannedOrder: plan.plannedOrder,
      }).then((answer) => {
        const settled = settleQueuedTurnMove(
          store.getQueuedTurns(scopeKey),
          id,
          plan.requestId,
          answer,
          plan.ownerOrder,
        );
        // The row started or was removed, or a later move of it settles it.
        if (!settled) return;
        store.setQueuedTurns(scopeKey, settled);
        if (answer.failure) setSendError(answer.failure);
      });
    },
  });
  const queuedBandHasMovableRow = queuedTurns.some((queued) =>
    queuedReorder.canMove(queued.id)
  );
  const ownerCanPauseQueuedTurns = queuedTurnOwnerCanPause(desktopApi, thread);
  useEffect(() => {
    if (!desktopApi?.onAgentEvent || !ownedComposerDraftStore) {
      return;
    }
    return desktopApi.onAgentEvent((event) => {
      if (event.notification.method !== "thread/turnQueue/updated") {
        return;
      }
      const notification = event.notification.params as {
        displayText?: unknown;
        inputUpdated?: unknown;
        paused?: unknown;
        pauseRevision?: unknown;
        queueEntryId?: unknown;
        status?: unknown;
        threadId?: unknown;
        title?: unknown;
      };
      if (
        typeof notification.threadId !== "string"
        || typeof notification.queueEntryId !== "string"
        || !agentEventMatchesThread(event, thread, notification.threadId)
      ) {
        return;
      }
      const current = ownedComposerDraftStore?.getQueuedTurns(
        composerScopeKey,
      ) ?? [];
      if (notification.status === "queued" || notification.status === "held") {
        // A title, input or pause refresh for a row already shown. The
        // snapshot projection keeps a title it has when a snapshot has none
        // (the snapshot may predate the title), so a cleared title clears
        // here, as it does in the main composer. Every queued and held event
        // carries the pause, so an absent flag is a row that is not paused.
        const title =
          typeof notification.title === "string" && notification.title
            ? notification.title
            : undefined;
        const inputUpdated = notification.inputUpdated === true;
        const ownerPause = {
          paused: notification.paused === true,
          ...(typeof notification.pauseRevision === "number"
            ? { pauseRevision: notification.pauseRevision }
            : {}),
        };
        let changed = false;
        const next = current.map((queued) => {
          if (queued.queueEntryId !== notification.queueEntryId) return queued;
          const retitled = Boolean(title) || inputUpdated;
          const updated = withOwnerPause({
            ...queued,
            ...(inputUpdated && typeof notification.displayText === "string"
              ? { text: notification.displayText }
              : {}),
            ...(retitled ? { title } : {}),
          }, ownerPause);
          if (
            !retitled
            && Boolean(updated.paused) === Boolean(queued.paused)
            && updated.pauseRevision === queued.pauseRevision
          ) {
            return queued;
          }
          changed = true;
          return updated;
        });
        if (changed) {
          ownedComposerDraftStore?.setQueuedTurns(composerScopeKey, next);
        }
        return;
      }
      if (
        notification.status !== "started"
        && notification.status !== "failed"
        && notification.status !== "cancelled"
        && notification.status !== "terminal"
      ) {
        return;
      }
      const next = current.filter(
        (queued) => queued.queueEntryId !== notification.queueEntryId,
      );
      if (next.length !== current.length) {
        ownedComposerDraftStore?.setQueuedTurns(composerScopeKey, next);
      }
      for (const removed of current) {
        if (removed.queueEntryId !== notification.queueEntryId) continue;
        const optimisticId = queuedOptimisticIdsRef.current.get(removed.id);
        queuedOptimisticIdsRef.current.delete(removed.id);
        // Cancelled from another surface: it will never reach the replay.
        if (optimisticId && notification.status === "cancelled") {
          sessionRef.current.removeOptimisticMessage(optimisticId);
        }
      }
    });
  }, [composerScopeKey, desktopApi, ownedComposerDraftStore, thread]);
  /* Every control in the bar is a glyph now, so every one of them needs
     the same hover affordance — a lone tooltip on ↗ reads as the other
     two being broken. The toggles say what the click will DO, which is
     the opposite of the state they are in. Short on purpose: the
     `aria-label` carries the thread title for screen readers, but a
     tooltip repeating it beside the title it names is noise. */
  const contextTooltip = {
    hide: "Hide thread context",
    show: "Show thread context",
  };
  const terminalTooltip = {
    close: "Close terminal",
    open: "Open terminal",
  };
  /* Where ↗ actually lands, which is not the same place for every card:
     a peer's thread opens in a window fronting that peer, a local one in
     the main window. The glyph alone cannot say that, so the tooltip
     does — and it names the peer, since a card only shows its instance
     as an icon now.

     Asks the SAME question `openThreadFully` asks — the thread's own ref,
     not `remoteInstanceId`, which also answers yes for a local thread in
     a window that carries a federation target. Two predicates for one
     sentence is how a tooltip ends up describing the other branch.

     The peer's name is decoration here, never the deciding factor:
     StarMapScreen reads it straight out of `displayLabelById` with no
     fallback, so an unlinked peer leaves it undefined — and gating the
     whole sentence on it told the operator "main window" right before
     opening a federation window. */
  const opensPeerWindow = Boolean(
    threadFederationTarget && isRemoteFederationTarget(threadFederationTarget),
  );
  const openFullTooltip = !opensPeerWindow
    ? "Open in the main window"
    : props.instanceLabel
      ? `Open in a window connected to ${props.instanceLabel}`
      : "Open in a window connected to that instance";
  const backendSummaries = useBackendSummaries(desktopApi, {
    suspended: props.active === false,
    // The composer needs model/runtime image capability before its first
    // paste or drop. Keep this target-scoped so a remote card reads the
    // owning peer's provider summary rather than the viewer's.
    federationTarget,
  });
  const backendSummariesRef = useRef(backendSummaries);
  backendSummariesRef.current = backendSummaries;
  const onSettingsMenuOpen = useCallback(() => {
    // A failed describe retries on the next open through the hook's
    // exported refresh path (a plain re-list for remote targets).
    if (backendSummariesRef.current.error) {
      void backendSummariesRef.current.refreshAcpAgents();
    }
  }, []);
  const backendSummary = backendSummaries.backends.find(
    (entry) => entry.kind === thread.source,
  );
  // This card has no reviewer picker, so it offers /review only where the
  // thread's own provider runs it. Codex is offered before its summary loads.
  const supportsReview =
    thread.source === "codex"
    || backendSummary?.capabilities.startReview === true;

  // The context satellite is a sibling rendered by the screen, so the session
  // data its panels need has to be published rather than passed down.
  //
  // Gated on a live subscriber rather than on `contextOpen`: collecting
  // edited-file groups walks the whole transcript, so a card would otherwise
  // redo it on every streamed entry for a rail nobody can see. The two differ
  // — the map unmounts every satellite at overview zoom without clearing the
  // flag — and the subscriber is the one that answers "is anything reading
  // this?".
  const contextDemand = useStarMapCardContextDemand(cardKey);
  const editedFileGroups = useMemo(
    () =>
      contextDemand
        ? collectEditedFileGroups({
            entries: session.entries,
            activeTurnId: session.activeTurnId,
            forkCreatedAt: thread.forkSourceThreadId
              ? thread.createdAt
              : undefined,
          })
        : undefined,
    [
      contextDemand,
      session.activeTurnId,
      session.entries,
      thread.createdAt,
      thread.forkSourceThreadId,
    ],
  );
  const artifactsCollectorRef = useRef<ThreadArtifactsCollector>(undefined);
  artifactsCollectorRef.current ??= createThreadArtifactsCollector();
  const artifactsCollector = artifactsCollectorRef.current;
  const artifacts = useMemo(
    () =>
      contextDemand
        ? artifactsCollector.collect({ entries: session.entries })
        : undefined,
    [artifactsCollector, contextDemand, session.entries],
  );
  const outputFilesCollector = useMemo(createThreadOutputFilesCollector, []);
  const outputFiles = useMemo(() => contextDemand && supportsThreadOutputFiles(thread.source)
    ? outputFilesCollector.collect({ entries: session.entries }) : undefined,
  [contextDemand, thread.source, session.entries, outputFilesCollector]);
  const contextOpen = Boolean(props.contextOpen);
  const onToggleContext = props.onToggleContext;
  const [changesReveal, setChangesReveal] = useState<ChangesReveal>();
  const prevContextOpenRef = useRef(contextOpen);
  useEffect(() => {
    if (prevContextOpenRef.current && !contextOpen) {
      setChangesReveal(undefined);
    }
    prevContextOpenRef.current = contextOpen;
  }, [contextOpen]);
  const showArtifactsInDetails = useCallback((section: ChangesRevealSection) => {
    if (!contextOpen) {
      onToggleContext(cardKey);
    }
    setChangesReveal((current) => ({ key: (current?.key ?? 0) + 1, section }));
  }, [cardKey, contextOpen, onToggleContext]);
  const pricing = session.response?.pricing;
  useEffect(() => {
    if (!contextDemand) return;
    publishStarMapCardContext(cardKey, {
      activeTurnId: session.activeTurnId,
      artifacts,
      outputFiles,
      changesReveal,
      editedFileGroups,
      pricing,
    });
  }, [
    artifacts,
    outputFiles,
    changesReveal,
    cardKey,
    contextDemand,
    editedFileGroups,
    pricing,
    session.activeTurnId,
  ]);
  useEffect(() => () => clearStarMapCardContext(cardKey), [cardKey]);

  /**
   * What the card can honestly offer the composer's mention pickers.
   *
   * Skills are thread-scoped — they come from this thread's linked
   * directories — so they use the same per-thread hook the full thread view
   * does, lazily: nothing is fetched until the operator types `$`.
   * Directories and threads are one local snapshot shared by every open
   * card. Both loads are triggered by the popover opening, so a card the
   * operator only reads costs neither.
   *
   * `#` also reaches peers, through the same federated search the sidebar's
   * jump uses. That matters more here than anywhere: a card on a star map
   * is usually open *because* of another instance.
   */
  const threadSkills = useThreadSkills({ desktopApi: props.active === false ? undefined : desktopApi, thread });
  const navigationSources = useComposerMentionSources({
    desktopApi: props.active === false ? undefined : desktopApi,
    federationTarget,
  });
  const ensureSkillsLoaded = threadSkills.ensureLoaded;
  const ensureNavigationLoaded = navigationSources.ensureLoaded;
  const mentionSources = useMemo<ComposerMentionSources>(
    () => ({
      commands: [
        ...(supportsReview
          ? [
              {
                name: "review",
                description:
                  "Review current staged, unstaged, and untracked changes",
                requiresNoAttachments: true,
                sourceLabel: "PwrAgent",
              },
            ]
          : []),
        ...threadSkills.providerCommands.map((command) => {
          const commandBackend = command.backend ?? thread.source;
          const commandName = command.name.startsWith("/")
            ? command.name.slice(1)
            : command.name;
          return {
            aliases: command.aliases,
            argumentHint: command.argumentHint,
            chip: backendDrawsCommandChips(commandBackend),
            description: command.description,
            name: command.name,
            // Codex compaction is a client action. ACP commands remain
            // ordinary prompt content and may accompany attachments.
            requiresNoAttachments:
              commandBackend === "codex" && commandName === "compact",
            skill: command.skill,
            sourceLabel: formatBackendLabel(commandBackend),
          };
        }),
      ],
      currentThreadKey: hashReferenceThreadIdentity(thread),
      currentThread: thread,
      directories: navigationSources.directories,
      ownerRankedDirectoryQuery: navigationSources.ownerRankedDirectoryQuery,
      instances: navigationSources.instances,
      ensureNavigationLoaded,
      releaseNavigationLoaded: navigationSources.release,
      navigationLoading: navigationSources.loading,
      navigationSettledQuery: navigationSources.settledQuery,
      ensureSkillsLoaded: (options) => {
        void ensureSkillsLoaded(options);
      },
      skillCatalogTargetKey: threadSkills.skillCatalogTargetKey,
      skillError: threadSkills.error,
      skillLoading: threadSkills.loading,
      viewerSearch: navigationSources.viewerSearch,
      searchRemoteThreads: desktopApi?.jumpSearchRemoteThreads,
      skills: threadSkills.skills,
      threads: navigationSources.threads,
    }),
    [
      desktopApi,
      ensureSkillsLoaded,
      navigationSources.directories,
      navigationSources.instances,
      navigationSources.viewerSearch,
      navigationSources.release,
      navigationSources.loading,
      navigationSources.ownerRankedDirectoryQuery,
      navigationSources.settledQuery,
      ensureNavigationLoaded,
      navigationSources.threads,
      supportsReview,
      threadSkills.providerCommands,
      threadSkills.skillCatalogTargetKey,
      threadSkills.error,
      threadSkills.loading,
      threadSkills.skills,
      thread,
    ],
  );

  const beginDrag = useCallback(
    (event: ReactPointerEvent, kind: DragState["kind"]) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      dragRef.current = {
        kind,
        moved: false,
        raised: onRaise(cardKey, false) === true,
        pointerId: event.pointerId,
        originX: event.clientX,
        originY: event.clientY,
        startRect: rect,
        lastRect: rect,
      };
      event.currentTarget.setPointerCapture?.(event.pointerId);
    },
    [cardKey, onRaise, rect],
  );

  /**
   * End the gesture and commit it, from wherever the news arrived.
   *
   * A drag has to survive losing its pointer: `pointerup` can go missing
   * (the capturing node reordered out from under the capture, the OS
   * taking the pointer for a window drag), and the drag state that
   * outlives it turns every later pointermove over the bar into a jump —
   * the card follows a mouse with no button held. So the release is
   * recognised from four places, and the gesture is idempotent: whichever
   * arrives first clears `dragRef`, and the rest no-op.
   */
  const finishDrag = useCallback(
    (drag: DragState) => {
      dragRef.current = undefined;
      onGuidesChange?.([]);
      if (drag.moved || drag.raised) onRectCommit?.(cardKey, drag.lastRect);
    },
    [cardKey, onGuidesChange, onRectCommit],
  );

  const continueDrag = useCallback(
    (event: ReactPointerEvent) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      // No button held: the release happened somewhere this card never
      // heard about. Take the move as the release rather than dragging the
      // card along behind a mouse the operator has let go of.
      if (event.buttons === 0) {
        finishDrag(drag);
        return;
      }
      // Screen pixels in, canvas pixels out.
      const zoom = scale > 0 ? scale : 1;
      const deltaX = (event.clientX - drag.originX) / zoom;
      const deltaY = (event.clientY - drag.originY) / zoom;
      const raw =
        drag.kind === "move"
          ? clampChatCardRect(
              {
                ...drag.startRect,
                left: drag.startRect.left + deltaX,
                top: drag.startRect.top + deltaY,
              },
              bounds,
            )
          : resizeChatCardRect({
              rect: drag.startRect,
              deltaX,
              deltaY,
              viewport: bounds,
            });
      const resolved = !event.altKey && resolveRect
        ? resolveRect(raw, drag.kind)
        : { rect: raw, guides: [] };
      const next = resolved.rect;
      drag.moved = true;
      drag.lastRect = next;
      onGuidesChange?.(resolved.guides);
      onRectChange(cardKey, next, true);
    },
    [bounds, cardKey, finishDrag, onGuidesChange, onRectChange, resolveRect, scale],
  );

  const endDrag = useCallback(
    (event: ReactPointerEvent) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      finishDrag(drag);
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture?.(event.pointerId);
      }
    },
    [finishDrag],
  );

  /**
   * The capture went away without a release of ours. Nothing left will
   * report this gesture, so close it here — and NOT by calling `endDrag`,
   * which would try to release a capture that no longer exists.
   */
  const dropDrag = useCallback(
    (event: ReactPointerEvent) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      finishDrag(drag);
    },
    [finishDrag],
  );

  // No window-resize clamp: the card is anchored in the map, not in the
  // window. Resizing the window changes what part of the galaxy is on
  // screen, which is a pan, not a reason to move a card off its spot.
  //
  // The CANVAS shrinking is a different matter. Archiving no longer
  // shrinks it (cloud extents are carried forward), but switching lens or
  // hiding offline instances still can, and the view clamps to the canvas
  // — so a card left outside the new bounds would be unreachable. Read
  // through a ref so this fires on a bounds change and not on every frame
  // of a drag.
  useEffect(() => {
    const clamped = clampChatCardRect(rectRef.current, {
      width: bounds.width,
      height: bounds.height,
    });
    if (
      clamped.left !== rectRef.current.left
      || clamped.top !== rectRef.current.top
      || clamped.width !== rectRef.current.width
      || clamped.height !== rectRef.current.height
    ) {
      onRectChange(cardKey, clamped);
    }
  }, [bounds.width, bounds.height, cardKey, onRectChange]);

  // The notice describes a turn ("steered into", "queued for the next"), so
  // it is only true while that turn runs. Left alone it would sit on an idle
  // card for hours claiming something is still in flight.
  const threadBusy = session.threadBusy;
  useEffect(() => {
    if (!threadBusy) setSendNotice(undefined);
  }, [threadBusy]);

  const activeTurnId = session.activeTurnId;
  /**
   * Structural only: whether this bridge can steer at all. Deliberately NOT
   * "and we know which turn to aim at" — that is a moment-to-moment fact,
   * and gating the steer chord on it would make it silently do nothing in
   * a state the operator cannot see or get out of. A steer that cannot be
   * aimed yet is reported, not silently unavailable.
   *
   * Backends that cannot steer reject the request, so even this is an
   * optimistic gate rather than a capability check; the rejection is
   * reported rather than swallowed.
   */
  const canSteer = Boolean(desktopApi?.steerTurn);

  const closeReviewSetup = useCallback(() => {
    if (reviewSubmitting) return;
    setReviewError(undefined);
    setReviewSetupOpen(false);
    // The editability transaction can echo Tiptap's pre-disable document
    // after the send path cleared it. Remounting only at this explicit review
    // boundary gives Cancel/Escape the main composer's clean-slate contract
    // without discarding ordinary card drafts on unrelated renders.
    setReviewComposerKey((current) => current + 1);
  }, [reviewSubmitting]);

  const submitReviewSetup = useCallback(
    async (request: StarMapReviewRequest): Promise<void> => {
      if (!composerReadinessRef.current) {
        setReviewError("Still loading thread configuration and its queue. Try again when ready.");
        return;
      }
      if (!supportsReview) {
        setReviewError("Selected backend does not support reviews.");
        return;
      }
      if (sessionRef.current.threadBusy) {
        setReviewError("Cannot start a review while a turn is in progress.");
        return;
      }
      if (!desktopApi?.startReview) {
        setReviewError("Review is not available for this thread.");
        return;
      }
      setReviewError(undefined);
      setReviewSubmitting(true);
      // Keep the form mounted until the owner accepts a next step. A
      // reconnect can change the route after the catalog was read.
      if (!request.continuation) {
        setReviewSetupOpen(false);
        setReviewComposerKey((current) => current + 1);
      }
      try {
        await desktopApi.startReview({
          backend: thread.source,
          federationTarget,
          threadId: thread.id,
          ...request,
          delivery: "inline",
        });
        setReviewSetupOpen(false);
        if (request.continuation) setReviewComposerKey((current) => current + 1);
      } catch (error) {
        const report = request.continuation ? setReviewError : setSendError;
        report(error instanceof Error ? error.message : "Could not start that review.");
      } finally {
        setReviewSubmitting(false);
      }
    },
    [desktopApi, federationTarget, supportsReview, thread.id, thread.source],
  );

  const reportAcceptedReply = useCallback(() => {
    try {
      void Promise.resolve(
        onUserRepliedToThread?.(threadRef.current),
      ).catch((error) => {
        console.warn(
          "Could not clear unread state after the accepted Star Map reply.",
          error,
        );
      });
    } catch (error) {
      // Seen-state bookkeeping is downstream of backend acceptance. A
      // bookkeeping failure must not roll back the accepted user message.
      console.warn(
        "Could not clear unread state after the accepted Star Map reply.",
        error,
      );
    }
  }, [onUserRepliedToThread]);

  /**
   * Returns whether the turn actually reached the backend. A peer can drop
   * mid-send, and when it does the operator must get their text back and
   * the transcript must not keep an optimistic message for a turn that
   * never started.
   *
   * While a turn is running the default delivery queues, as the main
   * composer's Queue does: `startTurn` reaches the owner's turn queue,
   * which holds it behind the running turn whether that turn is local, a
   * peer's, or a messaging adapter's, and the band shows it as a queued
   * row. `"steer"` instead hands it to the running turn; `steerTurn`
   * reports back whether the backend injected it or held it for the next.
   */
  const send = useCallback(
    async (
      text: string,
      imageAttachments: NavigationLaunchpadImageAttachment[] = [],
      fileAttachments: NavigationLaunchpadFileAttachment[] = [],
      delivery: "queue" | "steer" = "queue",
    ): Promise<boolean> => {
      if (!composerReadinessRef.current) {
        setSendError("Still loading thread configuration and its queue. Try again when ready.");
        return false;
      }
      setSendError(undefined);
      setAttachmentError(undefined);
      setSendNotice(undefined);
      const fileReferences = fileAttachments
        .map((attachment) =>
          buildDirectoryReferenceMarkdown({
            label: attachment.label,
            path: attachment.path,
          }),
        )
        .join("\n");
      const displayText = fileReferences
        ? text
          ? `${text}\n\n${fileReferences}`
          : fileReferences
        : text;
      const imageParts = imageAttachments.map((attachment, index) => ({
        alt: attachment.name || `Pasted image ${index + 1}`,
        type: "image" as const,
        url: attachment.url,
      }));
      const input = [
        ...(displayText
          ? [{ type: "text" as const, text: displayText }]
          : []),
        ...imageAttachments.map((attachment) => ({
          name: attachment.name,
          type: "image" as const,
          url: attachment.url,
        })),
        ...fileAttachments.map((attachment) => ({
          name: attachment.label,
          path: attachment.path,
          type: "localFile" as const,
        })),
      ];

      const reviewCommand = supportsReview ? parseReviewCommand(text) : undefined;
      if (reviewCommand) {
        if (imageAttachments.length > 0 || fileAttachments.length > 0) {
          setSendError("/review does not accept attachments.");
          return false;
        }
        if (sessionRef.current.threadBusy) {
          setSendError("Cannot start a review while a turn is in progress.");
          return false;
        }
        if (!desktopApi?.startReview) {
          setSendError("Review is not available for this thread.");
          return false;
        }
        if (text.trim().toLowerCase() === "/review") {
          setReviewError(undefined);
          setReviewSetupOpen(true);
          ensureNavigationLoaded(thread.linkedDirectories[0]?.path);
          return true;
        }
        try {
          await desktopApi.startReview({
            backend: thread.source,
            federationTarget,
            threadId: thread.id,
            target: reviewCommand.target,
            delivery: "inline",
          });
          return true;
        } catch (error) {
          setSendError(
            error instanceof Error
              ? error.message
              : "Could not start that review.",
          );
          return false;
        }
      }

      if (
        thread.source === "codex"
        && text.trim().toLowerCase() === "/compact"
      ) {
        if (imageAttachments.length > 0 || fileAttachments.length > 0) {
          setSendError("/compact does not accept attachments.");
          return false;
        }
        if (sessionRef.current.threadBusy) {
          setSendError("Cannot compact while a turn is in progress.");
          return false;
        }
        if (!desktopApi?.compactThread) {
          setSendError("Compaction is not available for this thread.");
          return false;
        }
        try {
          await desktopApi.compactThread({
            backend: thread.source,
            federationTarget,
            threadId: thread.id,
          });
          return true;
        } catch (error) {
          setSendError(
            error instanceof Error
              ? error.message
              : "Could not compact the thread.",
          );
          return false;
        }
      }

      // A steer whose turn ended before the click has nothing to steer
      // into, so it starts the next turn like any other send.
      let reviewRefusedSteer = false;
      if (delivery === "steer" && sessionRef.current.threadBusy) {
        if (!desktopApi?.steerTurn) {
          setSendError("This thread is busy and steering is unavailable.");
          return false;
        }
        if (!activeTurnId || isPendingTurnId(thread.id, activeTurnId)) {
          // Do NOT fall through to `startTurn` here. A thread can report
          // busy before its turn id is hydrated — a peer's or a messaging
          // adapter's turn does exactly that — and the operator asked for
          // this message to land inside that turn, not behind it. The id
          // arrives with the next thread read, so this is worth retrying
          // rather than quietly queueing instead.
          setSendError(
            "Still identifying the running turn — try again in a moment.",
          );
          return false;
        }
        const optimisticId = sessionRef.current.addOptimisticUserMessage(
          displayText,
          imageParts,
        );
        try {
          const response = await desktopApi.steerTurn({
            backend: thread.source,
            expectedTurnId: activeTurnId,
            federationTarget,
            input,
            // Main dedupes retries by request id, so it has to be fresh per
            // attempt or a corrected resend would return the first result.
            requestId: `star-map-chat-card:${cardKey}:${activeTurnId}:${Date.now()}`,
            threadId: thread.id,
          });
          reportAcceptedReply();
          setSendNotice(
            response.disposition === "queued"
              ? "Queued for the next turn."
              : "Steered into the running turn.",
          );
          return true;
        } catch (error) {
          sessionRef.current.removeOptimisticMessage(optimisticId);
          // The owner refuses before the provider sees the message, so it is
          // safe to queue it, as the main composer does.
          reviewRefusedSteer = error instanceof Error
            && error.message.includes(NATIVE_REVIEW_STEER_REFUSAL);
          if (!reviewRefusedSteer) {
            setSendError(
              error instanceof Error
                ? error.message
                : "Could not steer that turn.",
            );
            return false;
          }
        }
      }

      // Say why, as the steer branch does: the primary mid-turn action lands
      // here, and a bare `false` only hands the text back without a reason.
      if (!desktopApi?.startTurn) {
        setSendError("Sending is not available for this thread.");
        return false;
      }
      if (startRequestPendingRef.current) {
        setSendError("Still sending the previous message — try again in a moment.");
        return false;
      }
      startRequestPendingRef.current = true;
      const queueEntryId = createQueuedTurnId();
      const queuedProjection: ComposerQueuedTurnSnapshot = {
        id: queueEntryId,
        backendQueuePending: true,
        queueEntryId,
        text: displayText,
        imageAttachments,
        fileAttachments,
        input,
      };
      if (ownedComposerDraftStore) {
        ownedComposerDraftStore.setQueuedTurns(composerScopeKey, [
          ...ownedComposerDraftStore.getQueuedTurns(composerScopeKey),
          queuedProjection,
        ]);
      }
      // Pinned to the queue entry, not left to default to the running turn:
      // a message queued behind a turn is not part of it, and would
      // otherwise fold into that turn's own prompt when the text matches.
      const optimisticId = sessionRef.current.addOptimisticUserMessage(
        displayText,
        imageParts,
        queueEntryId,
      );
      queuedOptimisticIdsRef.current.set(queuedProjection.id, optimisticId);
      try {
        const response = await desktopApi.startTurn({
          backend: thread.source,
          federationTarget,
          threadId: thread.id,
          queueEntryId,
          input,
        });
        if (ownedComposerDraftStore) {
          const current = ownedComposerDraftStore.getQueuedTurns(
            composerScopeKey,
          );
          if (response.queueStatus === "queued") {
            const acknowledgedProjection = {
              ...queuedProjection,
              backendQueuePending: false,
              queueEntryId: response.queueEntryId ?? response.turnId,
              ...(typeof response.queueEntryCreatedAt === "number"
                ? { queueEntryCreatedAt: response.queueEntryCreatedAt }
                : {}),
            };
            ownedComposerDraftStore.setQueuedTurns(
              composerScopeKey,
              current.some((queued) => queued.id === queuedProjection.id)
                ? current.map((queued) =>
                    queued.id === queuedProjection.id
                      ? acknowledgedProjection
                      : queued,
                  )
                : [...current, acknowledgedProjection],
            );
          } else {
            ownedComposerDraftStore.setQueuedTurns(
              composerScopeKey,
              current.filter((queued) => queued.id !== queuedProjection.id),
            );
          }
        }
        if (response.queueStatus !== "queued") {
          queuedOptimisticIdsRef.current.delete(queuedProjection.id);
          // The started turn, not the text, identifies the owner's copy.
          sessionRef.current.bindOptimisticUserMessageToTurn(
            optimisticId,
            response.turnId,
          );
        }
        reportAcceptedReply();
        if (reviewRefusedSteer && response.queueStatus === "queued") {
          setSendNotice(
            "Queued for the next turn. This type of Codex review can't take messages mid-turn.",
          );
        }
        return true;
      } catch (error) {
        if (ownedComposerDraftStore) {
          ownedComposerDraftStore.setQueuedTurns(
            composerScopeKey,
            ownedComposerDraftStore
              .getQueuedTurns(composerScopeKey)
              .filter((queued) => queued.id !== queuedProjection.id),
          );
        }
        queuedOptimisticIdsRef.current.delete(queuedProjection.id);
        sessionRef.current.removeOptimisticMessage(optimisticId);
        setSendError(
          error instanceof Error
            ? error.message
            : "Could not send that message.",
        );
        return false;
      } finally {
        startRequestPendingRef.current = false;
      }
    },
    [
      activeTurnId,
      cardKey,
      composerScopeKey,
      desktopApi,
      ensureNavigationLoaded,
      federationTarget,
      reportAcceptedReply,
      supportsReview,
      thread.id,
      thread.linkedDirectories,
      thread.source,
      ownedComposerDraftStore,
    ],
  );

  const steer = useCallback(
    (
      text: string,
      imageAttachments?: NavigationLaunchpadImageAttachment[],
      fileAttachments?: NavigationLaunchpadFileAttachment[],
    ) => send(text, imageAttachments, fileAttachments, "steer"),
    [send],
  );

  const forgetQueuedTurn = useCallback(
    (queued: ComposerQueuedTurnSnapshot) => {
      ownedComposerDraftStore?.removeQueuedTurnById(composerScopeKey, queued.id);
      const optimisticId = queuedOptimisticIdsRef.current.get(queued.id);
      queuedOptimisticIdsRef.current.delete(queued.id);
      if (optimisticId) {
        sessionRef.current.removeOptimisticMessage(optimisticId);
      }
    },
    [composerScopeKey, ownedComposerDraftStore],
  );

  /** True once the owner has taken the message out of its queue. */
  const cancelQueuedTurn = useCallback(
    async (
      queued: ComposerQueuedTurnSnapshot,
      expectedContentHash?: string,
    ): Promise<boolean> => {
      if (!queued.queueEntryId) return true;
      if (!desktopApi?.cancelQueuedTurn) {
        setSendError("Queued turn cancellation is unavailable.");
        return false;
      }
      try {
        const response = await desktopApi.cancelQueuedTurn({
          ...(federationTarget ? { federationTarget } : {}),
          queueEntryId: queued.queueEntryId,
          expectedContentHash,
        });
        if (response.cancelled) return true;
        if (response.disposition === "already_admitted") {
          // It is running. Its `started` event retires the row; once there
          // is a turn id, nothing is left to wait for.
          if (response.turnId) {
            ownedComposerDraftStore?.removeQueuedTurnById(
              composerScopeKey,
              queued.id,
            );
          }
          return false;
        }
        setSendError(
          response.disposition === "content_changed"
            ? "The queued message changed. Open it again before editing."
            : "The queued turn is no longer waiting.",
        );
        return false;
      } catch (error) {
        setSendError(error instanceof Error ? error.message : String(error));
        return false;
      }
    },
    [composerScopeKey, desktopApi, federationTarget, ownedComposerDraftStore],
  );

  /** The owner's full input; a row not yet acknowledged shows its own copy. */
  const readQueuedMessage = useCallback(
    async (queued: ComposerQueuedTurnSnapshot): Promise<ReadQueuedTurnResponse> => {
      if (!queued.queueEntryId || queued.backendQueuePending) {
        return {
          queueEntryId: queued.id,
          contentHash: "",
          input: queued.input ?? [{ type: "text", text: queued.text }],
        };
      }
      if (!desktopApi?.readQueuedTurn) {
        throw new Error(
          "Full queued message content is unavailable. The message remains queued.",
        );
      }
      return await desktopApi.readQueuedTurn({
        backend: thread.source,
        threadId: thread.id,
        queueEntryId: queued.queueEntryId,
        ...(federationTarget ? { federationTarget } : {}),
      });
    },
    [desktopApi, federationTarget, thread.id, thread.source],
  );

  /** Runs one Edit or Delete per row; a click while one runs is dropped. */
  const runQueuedRowAction = useCallback(
    async (
      queued: ComposerQueuedTurnSnapshot,
      action: () => Promise<void>,
    ): Promise<void> => {
      const inFlight = queuedRowActionIdsRef.current;
      if (inFlight.has(queued.id)) return;
      inFlight.add(queued.id);
      setQueuedRowActionIds(new Set(inFlight));
      try {
        await action();
      } finally {
        inFlight.delete(queued.id);
        setQueuedRowActionIds(new Set(inFlight));
      }
    },
    [],
  );

  /** Pauses or resumes a row, as the main composer does; see `setQueuedTurnPausedIn`. */
  const setQueuedTurnPaused = useCallback(
    async (queued: ComposerQueuedTurnSnapshot, paused: boolean): Promise<void> => {
      const store = ownedComposerDraftStore;
      if (!store) return;
      const scopeKey = composerScopeKey;
      setSendError(undefined);
      const run = async (): Promise<void> => {
        const failure = await setQueuedTurnPausedIn({
          queued,
          paused,
          read: () => store.getQueuedTurns(scopeKey),
          write: (turns) => store.setQueuedTurns(scopeKey, turns),
          desktopApi,
          federationTarget,
        });
        if (failure) setSendError(failure);
      };
      // Only a request to the owner can be in flight.
      await (queued.queueEntryId ? runQueuedRowAction(queued, run) : run());
    },
    [composerScopeKey, desktopApi, federationTarget, ownedComposerDraftStore, runQueuedRowAction],
  );

  const deleteQueuedTurn = useCallback(
    (queued: ComposerQueuedTurnSnapshot) => runQueuedRowAction(queued, async () => {
      setSendError(undefined);
      if (await cancelQueuedTurn(queued)) {
        forgetQueuedTurn(queued);
      }
    }),
    [cancelQueuedTurn, forgetQueuedTurn, runQueuedRowAction],
  );

  const editQueuedTurn = useCallback(
    (queued: ComposerQueuedTurnSnapshot) => runQueuedRowAction(queued, async () => {
      setSendError(undefined);
      let editable = queued;
      let contentHash: string | undefined;
      if (queued.queueEntryId) {
        if (!desktopApi?.readQueuedTurn) {
          setSendError(
            "Full queued message content is unavailable. The message remains queued.",
          );
          return;
        }
        try {
          // The row holds a display preview; only the owner's input is
          // editable content.
          const content = await desktopApi.readQueuedTurn({
            backend: thread.source,
            threadId: thread.id,
            queueEntryId: queued.queueEntryId,
            forEdit: true,
            ...(federationTarget ? { federationTarget } : {}),
          });
          contentHash = content.contentHash;
          editable = restoreQueuedMessage(queued, content);
        } catch (error) {
          setSendError(error instanceof Error ? error.message : String(error));
          return;
        }
      }
      if (!(await cancelQueuedTurn(queued, contentHash))) return;
      forgetQueuedTurn(queued);
      setDraftRestore((current) => ({
        id: (current?.id ?? 0) + 1,
        draft: editable.text,
        imageAttachments: editable.imageAttachments,
        fileAttachments: editable.fileAttachments,
      }));
    }),
    [
      cancelQueuedTurn,
      desktopApi,
      federationTarget,
      forgetQueuedTurn,
      runQueuedRowAction,
      thread.id,
      thread.source,
    ],
  );

  const interrupt = useCallback(async () => {
    if (!desktopApi?.interruptTurn || !activeTurnId) return;
    try {
      await desktopApi.interruptTurn({
        backend: thread.source,
        federationTarget,
        threadId: thread.id,
        turnId: activeTurnId,
      });
    } catch (error) {
      setSendError(
        error instanceof Error ? error.message : "Could not interrupt the turn.",
      );
    }
  }, [activeTurnId, desktopApi, federationTarget, thread.id, thread.source]);

  // The composer takes a plain `() => void`; an inline arrow here would be
  // a fresh prop on every render and would defeat the memo boundary on its
  // own.
  const onInterrupt = useCallback(() => {
    void interrupt();
  }, [interrupt]);

  /**
   * Backend describe for the settings chip's menu, shared through
   * `useBackendSummaries` so the card follows the app's refresh events and
   * provider-status agent events instead of caching one describe forever.
   * Disabled until the menu first opens — a card the operator only reads
   * never pays for the describe. The hook takes the card's federation
   * target, so a card over a peer's thread lists the peer's models.
   */
  /**
   * Optimistic view of the chip's settings between a menu selection and
   * the thread-state bus round-trip. Mirrors the optimistic snapshot patch
   * `useThreadNavigation.setThreadModelSettings` applies, which this
   * surface cannot reach; without it the chip lags a click behind and a
   * second Fast-mode click re-sends the same value instead of toggling.
   * Entries drop as soon as the live summary reflects them, and the whole
   * overlay clears when a mutation fails.
   */
  const [optimisticSettings, setOptimisticSettings] = useState<
    Partial<
      Pick<
        NavigationThreadSummary,
        "fastMode" | "model" | "reasoningEffort" | "serviceTier" | "cyberAccessProgram"
      >
    >
  >({});
  const threadId = thread.id;
  const threadSource = thread.source;
  const threadModel = optimisticSettings.model ?? selectedConfiguration?.model;
  const threadReasoningEffort =
    optimisticSettings.reasoningEffort ?? selectedConfiguration?.reasoningEffort;
  const threadServiceTier = "serviceTier" in optimisticSettings
    ? optimisticSettings.serviceTier : selectedConfiguration?.serviceTier;
  const threadFastMode = optimisticSettings.fastMode ?? selectedConfiguration?.fastMode;
  const threadCyberProgram = "cyberAccessProgram" in optimisticSettings
    ? optimisticSettings.cyberAccessProgram : selectedConfiguration?.cyberAccessProgram;
  // Sandbox changes can remain queued after the mutation resolves.
  const threadExecutionMode = selectedConfiguration?.executionMode;
  const modelOptions = backendSummary?.launchpadOptions?.models ?? [];
  const selectedModelOption =
    findModelOption(modelOptions, threadModel)
    ?? modelOptions.find((option) => option.current)
    ?? modelOptions.find((option) => option.supportsReasoning)
    ?? modelOptions[0];
  // `canSteer` is optimistic so the chord always answers. With Follow-up
  // behavior on Steer, Enter itself steers, and it must not fail on every send.
  const steerBlockedReason = backendSummary?.capabilities?.steerTurn === false
    ? `${formatBackendLabel(thread.source, backendSummaries.backends)} can't take messages mid-turn`
    : selectedModelOption?.supportsSteering === false
      ? `${selectedModelOption.label ?? selectedModelOption.id} can't take messages mid-turn`
      : activeTurnId && !isPendingTurnId(thread.id, activeTurnId)
        ? undefined
        : TURN_NOT_IDENTIFIED;
  // Match the full composer: only explicit negative capability signals gate
  // images. An absent summary or undefined field remains backward-compatible
  // and assumes support, including for remote owners on older versions.
  const imagesSupported =
    selectedModelOption?.supportsImage !== false
    && backendSummary?.acp?.runtime?.agentCapabilities?.prompt?.image !== false;
  const imagesUnsupportedLabel =
    selectedModelOption?.label
    ?? threadModel
    ?? backendSummary?.label
    ?? "This mode";
  useEffect(() => {
    if (imagesSupported) {
      setAttachmentError(undefined);
    }
  }, [imagesSupported]);
  useEffect(() => {
    // Via the ref so the effect can key on the scalar fields alone.
    const summary = configurationRef.current;
    setOptimisticSettings((current) => {
      const kept = Object.entries(current).filter(
        ([key, value]) =>
          summary?.[key as keyof NavigationThreadSummary] !== value,
      );
      return kept.length === Object.keys(current).length
        ? current
        : Object.fromEntries(kept);
    });
  }, [
    selectedConfiguration?.fastMode,
    selectedConfiguration?.serviceTier,
    selectedConfiguration?.model,
    selectedConfiguration?.reasoningEffort,
    selectedConfiguration?.cyberAccessProgram,
  ]);

  /**
   * Escalating a thread to Full Access goes through the shared gate
   * rather than straight to `setThreadExecutionMode`. The confirmation
   * used to be composer-local state, which made this chip a one-click,
   * un-gated escalation. This window carries no settings state of its
   * own, so the gate reads the dismissed-forever preference itself.
   */
  const pendingAccessAcpOptionRef = useRef<ProviderAccessAcpOption | undefined>(undefined);
  const applyExecutionMode = useCallback(
    (executionMode: ThreadExecutionMode): void => {
      const setExecutionMode = desktopApi?.setThreadExecutionMode;
      const acpOption = pendingAccessAcpOptionRef.current;
      pendingAccessAcpOptionRef.current = undefined;
      if (!setExecutionMode || !composerReadinessRef.current) return;
      void setExecutionMode({
        backend: threadSource,
        executionMode,
        ...(acpOption && acpOption.source !== "model" ? { acpMode: acpOption } : {}),
        federationTarget,
        threadId,
      }).catch((error: unknown) => {
        setOptimisticSettings({});
        setSendError(
          error instanceof Error
            ? error.message
            : "Could not change access mode.",
        );
      });
    },
    [desktopApi, federationTarget, threadId, threadSource],
  );
  const {
    confirmExecutionModeSelection,
    fullAccessRiskDialog,
    requestExecutionModeSelection,
    requiresConfirmation: requiresExecutionModeConfirmation,
  } =
    useExecutionModeSelection({
      applyExecutionMode,
      currentExecutionMode: threadExecutionMode,
      desktopApi,
    });
  const threadAcpCurrentModeId =
    selectedConfiguration?.acpRuntime?.currentModeId ?? thread.acpRuntime?.currentModeId;
  const threadAcpModeConfigValue =
    selectedConfiguration?.acpRuntime?.configValues?.mode ?? thread.acpRuntime?.configValues?.mode;

  /**
   * The model pill: the same control and the same mutations as the full
   * composer's, for this thread's own provider. A floating card cannot
   * switch providers, so the provider is fixed.
   *
   * Deliberately delta-stable: nothing here reads the streaming session,
   * and the deps are scalars, so the memo boundary on the composer holds
   * through a running turn and across snapshot refreshes.
   */
  const modelSettings = useMemo<CompactComposerModelSettings | undefined>(() => {
    if (!desktopApi) return undefined;
    const setModelSettings = desktopApi.setThreadModelSettings;
    const patchModelSettings = (
      patch: Partial<
        Pick<NavigationThreadSummary, "model" | "reasoningEffort" | "fastMode" | "serviceTier" | "cyberAccessProgram">
      >,
    ) => {
      if (!setModelSettings || !composerReadinessRef.current) return;
      setOptimisticSettings((current) => ({
        ...current,
        ...("model" in patch && patch.model !== undefined
          ? { model: patch.model }
          : {}),
        ...("reasoningEffort" in patch && patch.reasoningEffort !== undefined
          ? { reasoningEffort: patch.reasoningEffort }
          : {}),
        ...("serviceTier" in patch ? { serviceTier: patch.serviceTier } : {}),
        ...("fastMode" in patch && patch.fastMode !== undefined
          ? { fastMode: patch.fastMode }
          : {}),
        ...("cyberAccessProgram" in patch ? { cyberAccessProgram: patch.cyberAccessProgram } : {}),
      }));
      // Resetting Cyber access sends no model, as the full composer's
      // reset does, so the owner returns the thread to automatic.
      const resetCyberAccess = threadSource === "codex" && "cyberAccessProgram" in patch
        && patch.cyberAccessProgram === undefined;
      // Same request construction as useThreadNavigation's
      // setThreadModelSettings: carry the current model when the patch does
      // not name one, and only send fastMode for Codex threads. The carried
      // model is the optimistic one, so a reasoning or fast change made
      // before a model change round-trips cannot revert the model.
      void setModelSettings({
        backend: threadSource,
        federationTarget,
        threadId,
        ...("model" in patch
          ? { model: patch.model }
          : threadModel && !resetCyberAccess
            ? { model: threadModel }
            : {}),
        ...("reasoningEffort" in patch
          ? { reasoningEffort: patch.reasoningEffort }
          : {}),
        ...("serviceTier" in patch ? { serviceTier: patch.serviceTier } : {}),
        ...(threadSource === "codex" && "fastMode" in patch
          ? { fastMode: patch.fastMode }
          : {}),
        ...(threadSource === "codex" && "cyberAccessProgram" in patch
          ? { cyberAccessProgram: patch.cyberAccessProgram }
          : {}),
      }).catch((error: unknown) => {
        setOptimisticSettings({});
        setSendError(
          error instanceof Error
            ? error.message
            : "Could not change model settings.",
        );
      });
    };
    const launchpadOptions = backendSummary?.launchpadOptions;
    const models = launchpadOptions?.models ?? [];
    const currentModelOption = findModelOption(models, threadModel);
    const supportsReasoning =
      currentModelOption?.supportsReasoning
      ?? Boolean(launchpadOptions?.reasoningEfforts?.length);
    const reasoningEfforts = supportsReasoning
      ? currentModelOption?.reasoningEfforts
        ?? launchpadOptions?.reasoningEfforts
        ?? []
      : [];
    const supportsFast =
      threadSource === "codex"
        ? currentModelOption?.supportsFast
          ?? launchpadOptions?.supportsFastMode
          ?? false
        : false;
    const speeds = threadSource === "codex"
      ? codexSpeedOptions(currentModelOption, true, supportsFast)
      : [];
    const fastOnly = speeds.includes("fast") && !speeds.includes("ultrafast");
    const loading = Boolean(desktopApi.listBackends) && !backendSummaries.loaded;
    const { stops, hasModelDefault } = splitEffortChoices(reasoningEfforts);
    // Shown before any catalog is read: the card names the thread's own
    // model, and why there is nothing else to choose yet.
    if (!threadModel && models.length === 0 && stops.length === 0) return undefined;
    const retired = isRetiredDaybreakAlias(threadModel);
    const modelLabel = retired ? "Retired model" : currentModelOption?.label ?? threadModel ?? "Default model";
    const canChange = Boolean(setModelSettings);
    // Mirror the full composer's model change: a model that cannot reason
    // clears the effort, one that cannot go fast clears fast, and a Daybreak
    // badge pick carries its program.
    const changeModel = (model: string, program?: CyberAccessProgram) => {
      const nextOption = models.find((option) => option.id === model);
      const nextSupportsReasoning =
        nextOption?.supportsReasoning
        ?? Boolean(launchpadOptions?.reasoningEfforts?.length);
      const nextSupportsFast =
        threadSource === "codex"
          ? nextOption?.supportsFast
            ?? launchpadOptions?.supportsFastMode
            ?? false
          : false;
      patchModelSettings({
        model,
        ...(nextSupportsReasoning ? {} : { reasoningEffort: undefined }),
        ...(nextSupportsFast ? {} : { fastMode: undefined }),
        ...(program ? { cyberAccessProgram: program } : {}),
      });
    };
    return {
      ariaLabel: "Model settings",
      provider: {
        label: formatOwnerProviderLabel(threadSource, threadModel, backendSummaries.backends),
        note: "Fixed for this thread",
      },
      model: {
        value: threadModel ?? "",
        label: modelLabel,
        kind: threadSource,
        models,
        // The card changes this thread, so it lists what the full
        // composer's pill lists for it.
        thread: { model: threadModel },
        leadingOptions: threadModel && !retired && models.length > 0 && !currentModelOption
          ? [{ value: threadModel, label: threadModel, disabled: true,
              description: "This model is absent from this provider's catalog. Choose an available model." }]
          : [],
        emptyOptions: [{
          value: threadModel ?? "",
          label: modelLabel,
          description: loading
            ? "Loading models…"
            : backendSummaries.error
              ? "Couldn't load models."
              : "No other models available.",
        }],
        disabled: !canChange || models.length === 0,
        onChange: (model: string) => changeModel(model),
        // The same Daybreak toggle and row badges as the full composer.
        ...(threadSource === "codex" && !codexProviderIdOfModel(threadModel) ? {
          cyber: {
            program: threadCyberProgram,
            onReset: () => patchModelSettings({ cyberAccessProgram: undefined }),
            onSelect: (program: CyberAccessProgram, model?: string) => {
              if (model && model !== threadModel) changeModel(model, program);
              else patchModelSettings({ cyberAccessProgram: program });
            },
          },
        } : {}),
      },
      ...(stops.length > 0 || hasModelDefault || threadReasoningEffort ? {
        effort: {
          stops,
          value: threadReasoningEffort,
          ...(hasModelDefault ? { defaultOption: { value: MODEL_DEFAULT_EFFORT, label: "Default" } } : {}),
          disabled: !canChange,
          onChange: (reasoningEffort: string) => patchModelSettings({ reasoningEffort }),
        },
      } : {}),
      ...(speeds.length > 1 && backendSummary?.codexFastAllowed === false ? { speed: FAST_MODE_OFF } : speeds.includes("ultrafast") ? {
        speed: {
          options: speeds,
          value: selectedCodexSpeed({ serviceTier: threadServiceTier, fastMode: threadFastMode }),
          disabled: !canChange,
          onChange: (speed: CodexSpeed) => patchModelSettings(codexSpeedSettings(speed)),
        },
      } : fastOnly ? {
        speed: {
          options: ["standard", "fast"] as CodexSpeed[],
          value: threadFastMode ? "fast" as const : "standard" as const,
          disabled: !canChange,
          onChange: (speed: CodexSpeed) => patchModelSettings({ fastMode: speed === "fast" }),
        },
      } : {}),
      onOpenChange: (open: boolean) => {
        if (open) onSettingsMenuOpen();
      },
    };
  }, [
    backendSummaries.backends,
    backendSummaries.error,
    backendSummaries.loaded,
    backendSummary,
    desktopApi,
    federationTarget,
    onSettingsMenuOpen,
    threadId,
    threadModel,
    threadReasoningEffort,
    threadSource,
    threadFastMode,
    threadServiceTier,
    threadCyberProgram,
  ]);

  const resetUnavailable = composerReady && desktopApi?.setThreadModelSettings ? modelSettings?.model.cyber?.onReset : undefined;
  const accessHold = useAccessReset(
    composerScopeKey,
    findModelOption(modelOptions, threadModel),
    // Keep Send blocked until the owner confirms an optimistic clear.
    threadSource === "codex" ? threadCyberProgram ?? selectedConfiguration?.cyberAccessProgram : undefined,
    resetUnavailable,
  );

  /**
   * The strip's access picker: the same control the full composer offers,
   * minus what a floating card cannot honestly host (workspace handoff and
   * environments need the handoff dialog and launchpad state — those stay
   * behind Open in full view). Choosing Full Access confirms inline, with
   * Allow and Cancel under the level bar; the gate still owns the rule and
   * the dismissed-forever preference.
   */
  const settingsMenu = useMemo<CompactComposerSettingsMenu | undefined>(() => {
    if (!desktopApi) return undefined;
    const setExecutionMode = desktopApi.setThreadExecutionMode;
    // Use the shared provider access control so Star Map cards offer the exact
    // same single Access control as the full composer (including Antigravity's
    // unified Default Access / native modes / Full Access list).
    const accessControl = resolveProviderAccessControl({
      backend: backendSummary,
      state: {
        executionMode: threadExecutionMode,
        acpRuntime: {
          ...(threadAcpCurrentModeId ? { currentModeId: threadAcpCurrentModeId } : {}),
          ...(threadAcpModeConfigValue ? { configValues: { mode: threadAcpModeConfigValue } } : {}),
        },
      },
    });
    const access: CompactComposerAccess | undefined =
      setExecutionMode
      && accessControl
      && accessControl.kind !== "acp"
      // One mode the thread can actually run at leaves nothing to choose.
      && accessControl.options.filter((option) => option.available).length > 1
        ? {
            backend: backendSummary?.kind ?? threadSource,
            control: accessControl,
            needsConfirmation: (option) =>
              option.requiresFullAccessConfirmation
              && requiresExecutionModeConfirmation(option.executionMode),
            onCommit: (option, confirmed) => {
              pendingAccessAcpOptionRef.current = option.acpOption;
              if (!option.requiresFullAccessConfirmation) {
                applyExecutionMode(option.executionMode);
              } else if (confirmed) {
                confirmExecutionModeSelection(option.executionMode);
              } else {
                // The gate decides between prompting and applying; the
                // apply half is `applyExecutionMode` above.
                requestExecutionModeSelection(option.executionMode);
              }
            },
          }
        : undefined;
    return {
      onOpen: onSettingsMenuOpen,
      ...(access ? { access } : {}),
    };
  }, [
    applyExecutionMode,
    backendSummary,
    confirmExecutionModeSelection,
    desktopApi,
    onSettingsMenuOpen,
    requestExecutionModeSelection,
    requiresExecutionModeConfirmation,
    threadAcpCurrentModeId,
    threadAcpModeConfigValue,
    threadExecutionMode,
    threadSource,
  ]);

  /**
   * Plain actions at the bottom of the settings chip's menu. Anything
   * needing skills or launchpad state lives behind the header's Open button
   * in the full thread view.
   */
  const secondaryActions = useMemo<CompactComposerAction[]>(() => {
    const entries: CompactComposerAction[] = [];
    if (desktopApi?.compactThread) {
      entries.push({
        key: "compact",
        // Compaction rewrites history mid-turn, so gate it on an idle
        // thread the same way the full composer's /compact does.
        disabled: session.threadBusy,
        label: "Compact thread",
        onSelect: () => {
          void desktopApi
            .compactThread?.({
              backend: threadSource,
              federationTarget,
              threadId,
            })
            .catch((error: unknown) => {
              setSendError(
                error instanceof Error
                  ? error.message
                  : "Could not compact the thread.",
              );
            });
        },
      });
    }
    entries.push({
      key: "open-full",
      label: "Open in full view",
      // Via the ref so a snapshot refresh does not re-mint the actions and
      // re-render the memoized composer.
      onSelect: () => onOpenFull(threadRef.current),
    });
    return entries;
  }, [
    desktopApi,
    federationTarget,
    onOpenFull,
    session.threadBusy,
    threadId,
    threadSource,
  ]);

  const style: CSSProperties = {
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    zIndex: props.zIndex,
  };

  return (
    <section
      aria-label={`Chat: ${thread.title}`}
      className="star-map-chat-card"
      data-card-mount={cardMount}
      data-composer-block={composerBlockReason}
      data-detail-identity={requestedIdentity}
      onPointerDown={() => onRaise(cardKey)}
      style={style}
    >
      {expandedImage ? (
        <ImageLightbox
          src={expandedImage.url}
          alt={expandedImage.alt ?? "Expanded image"}
          position={expandedImageIndex >= 0 ? expandedImageIndex + 1 : undefined}
          total={expandedImageIndex >= 0 ? threadImageGallery.length : undefined}
          onClose={() => setExpandedImage(undefined)}
          onNext={
            expandedImageIndex >= 0 && expandedImageIndex < threadImageGallery.length - 1
              ? () => setExpandedImage(threadImageGallery[expandedImageIndex + 1])
              : undefined
          }
          onPrevious={
            expandedImageIndex > 0
              ? () => setExpandedImage(threadImageGallery[expandedImageIndex - 1])
              : undefined
          }
        />
      ) : null}
      <header
        className="star-map-chat-card__bar"
        onPointerDown={(event) => beginDrag(event, "move")}
        onPointerMove={continueDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={dropDrag}
      >
        {props.instanceIcon ? (
          <span className="star-map-chat-card__watermark" aria-hidden="true">
            <CelestialIcon icon={props.instanceIcon} size={72} />
          </span>
        ) : null}
        <span
          className="star-map-chat-card__title"
          onMouseEnter={(event) =>
            showBarTooltip(event.currentTarget, thread.title)
          }
          onMouseLeave={hideBarTooltip}
        >
          {thread.title}
        </span>
        {props.instanceLabel ? (
          /* Identity, not prose. The machine name ran to a full hostname
             plus directory ("Harold-MBP-M2-Max / work") and took more of
             the bar than the thread title beside it, so the icon carries
             it and the name lives in the tooltip and the accessible
             name. The icon is the SAME celestial mark the map gives this
             instance, so a card and its star read as one thing.

             Text is the fallback whenever no mark can render: before the
             assignment snapshot lands `iconFor` returns undefined, and a
             peer on a newer build can name an icon this build has never
             heard of — the celestial contract says treat that as
             unassigned, and `CelestialIcon` renders null for it, which
             would leave an empty slot where the instance should be.
             Identity must never silently vanish. */
          <span
            className={`star-map-chat-card__instance${
              isCelestialIconId(props.instanceIcon)
                ? " star-map-chat-card__instance--icon"
                : ""
            }`}
            onMouseEnter={(event) =>
              showBarTooltip(event.currentTarget, props.instanceLabel)
            }
            onMouseLeave={hideBarTooltip}
          >
            {isCelestialIconId(props.instanceIcon) ? (
              <CelestialIcon
                aria-label={`Instance: ${props.instanceLabel}`}
                icon={props.instanceIcon}
                size={14}
              />
            ) : (
              props.instanceLabel
            )}
          </span>
        ) : undefined}
        {/* One group, so the three things the operator DOES to a card read
            as a cluster instead of three lone glyphs drifting between the
            title and the close button. Close stays outside it: a
            destructive control should not sit flush against the controls
            the hand reaches for repeatedly. */}
        <span className="star-map-chat-card__actions">
          <button
            aria-expanded={props.contextOpen ?? false}
            aria-label={
              props.contextOpen
                ? `Hide thread context for ${thread.title}`
                : `Show thread context for ${thread.title}`
            }
            className={`star-map-chat-card__rail-toggle${
              props.contextOpen ? " is-on" : ""
            }`}
            onClick={(event) => {
              props.onToggleContext(cardKey);
              relabelBarTooltip(
                event.currentTarget,
                props.contextOpen ? contextTooltip.show : contextTooltip.hide,
              );
            }}
            onMouseEnter={(event) =>
              showBarTooltip(
                event.currentTarget,
                props.contextOpen ? contextTooltip.hide : contextTooltip.show,
              )
            }
            onMouseLeave={hideBarTooltip}
            onPointerDown={(event) => event.stopPropagation()}
            type="button"
          >
            ⌸
          </button>
          <button
            aria-expanded={props.terminalOpen ?? false}
            aria-label={
              props.terminalOpen
                ? `Close terminal for ${thread.title}`
                : `Open terminal for ${thread.title}`
            }
            className={`star-map-chat-card__rail-toggle${
              props.terminalOpen ? " is-on" : ""
            }`}
            onClick={(event) => {
              props.onToggleTerminal(cardKey);
              relabelBarTooltip(
                event.currentTarget,
                props.terminalOpen ? terminalTooltip.open : terminalTooltip.close,
              );
            }}
            onMouseEnter={(event) =>
              showBarTooltip(
                event.currentTarget,
                props.terminalOpen ? terminalTooltip.close : terminalTooltip.open,
              )
            }
            onMouseLeave={hideBarTooltip}
            onPointerDown={(event) => event.stopPropagation()}
            type="button"
          >
            &gt;_
          </button>
          <button
            aria-label={`Open ${thread.title} in the full thread view`}
            className="star-map-chat-card__expand"
            onClick={() => onOpenFull(thread)}
            onMouseEnter={(event) =>
              showBarTooltip(event.currentTarget, openFullTooltip)
            }
            onMouseLeave={hideBarTooltip}
            onPointerDown={(event) => event.stopPropagation()}
            type="button"
          >
            {/* Was the word "Open". The glyph says the same thing in a
                sixth of the bar, and it is the one control here that leaves
                the map, so it earns the direction the other two do not. */}
            ↗
          </button>
        </span>
        <button
          aria-label={`Close chat: ${thread.title}`}
          className="star-map-chat-card__close"
          onClick={() => props.onClose(cardKey)}
          onMouseEnter={(event) =>
            showBarTooltip(event.currentTarget, "Close chat")
          }
          onMouseLeave={hideBarTooltip}
          onPointerDown={(event) => event.stopPropagation()}
          type="button"
        >
          ×
        </button>
      </header>

      <div className="star-map-chat-card__body">
        <div className="star-map-chat-card__transcript">
          <TranscriptList
            activeTurnId={session.activeTurnId}
            activeTurnStartedAt={session.activeTurnStartedAt}
            desktopApi={desktopApi}
            directoryPaths={transcriptDirectoryPaths(thread)}
            entries={transcriptWindow.visibleEntries}
            error={session.readFailure ?? session.error}
            onRetryLoad={session.reload}
            launchedThreads={selectedConfiguration?.launchedThreadLog ?? thread.launchedThreadLog}
            launchedTodos={launchedTodos}
            loading={session.loading}
            loadingMore={session.loadingMore}
            onLoadOlder={transcriptWindow.loadOlder}
            onOpenArtifactsInDetails={showArtifactsInDetails}
            onOpenImage={setExpandedImage}
            pagination={transcriptWindow.visiblePagination}
            peerCapabilities={thread.federation?.capabilities}
            parentThreadId={thread.id}
            parentThreadBackend={thread.source}
            pendingAssistantMessage={session.pendingAssistantMessage}
            pendingMcpInteraction={session.pendingMcpInteraction}
            pendingRequest={session.pendingRequest}
            pendingStatusText={session.pendingStatusText}
            pendingRemoteWork={isThreadRemoteWorkHere(thread)}
            pendingUserInput={session.pendingUserInput}
            prependAnchorId={transcriptWindow.contiguousStartEntry?.id}
            quoteThreadKey={quoteThreadKey}
            runningTurnUsageText={session.runningTurnUsageText}
            threadId={thread.id}
            threadLinkSource={threadLinkSource}
            transientMessages={session.transientMessages}
            {...transcriptControls}
          />
          {pendingRequestError ? (
            <TranscriptError desktopApi={desktopApi} text={pendingRequestError} />
          ) : null}
        </div>

        {/* The band above the compact composer: capped and scrolling, so no
            queue length can push the composer out of the card. */}
        <div className="star-map-chat-card__band">
          <MemoizedActiveSubAgentsStrip
            desktopApi={desktopApi}
            onRefreshNavigation={refreshSubAgentDetail}
            thread={selectedConfiguration ?? thread}
          />
          <MemoizedActiveDecisionBatchesStrip desktopApi={desktopApi} thread={thread} />

          {sendError || attachmentError || readinessError ? (
            <p className="star-map-chat-card__error" role="alert">
              {sendError ?? attachmentError ?? readinessError}
              {readinessError ? <button onClick={() => {
                void selectedDetail.refresh();
                void queueReadiness.refresh();
              }} type="button">Retry thread</button> : undefined}
            </p>
          ) : sendNotice ? (
            <p className="star-map-chat-card__notice" role="status">
              {sendNotice}
            </p>
          ) : undefined}

          {queuedTurns.map((queued, index) => (
            <div
              aria-label={
                queued.paused
                  ? index === 0 ? "Paused queued message" : `Paused queued message ${index + 1}`
                  : index === 0 ? "Queued message" : `Queued message ${index + 1}`
              }
              className={[
                "composer__queued composer__queued--message composer__queued--compact",
                queued.paused ? "composer__queued--paused composer__queued--pinned-actions" : "",
                queuedBandHasMovableRow ? "composer__queued--reorderable" : "",
                queuedReorder.canMove(queued.id) ? "composer__queued--movable" : "",
              ].filter(Boolean).join(" ")}
              data-queued-reorder-id={queued.id}
              key={queued.id}
              onKeyDown={(event) => queuedReorder.onKeyDown(event, queued.id)}
              onPointerDown={(event) => queuedReorder.onPointerDown(event, queued.id)}
            >
              <QueuedMessageInspector
                load={() => readQueuedMessage(queued)}
                desktopApi={desktopApi}
                leading={queuedBandHasMovableRow ? (
                  queuedReorder.canMove(queued.id) ? (
                    <QueuedRowGrip
                      title={
                        queuedReorderRows[index]?.title
                        ?? queued.title
                        ?? formatQueuedMessagePreviewPlainText(queuedTurnPreview(queued), threadLinks)
                      }
                    />
                  ) : (
                    <span className="composer__queued-grip composer__queued-grip--empty" aria-hidden="true" />
                  )
                ) : null}
                actions={
                  <>
                    {queued.paused ? (
                      <button
                        className="composer__secondary-action"
                        disabled={
                          !canResumeQueuedTurn(queued, ownerCanPauseQueuedTurns)
                          || queuedRowActionIds.has(queued.id)
                        }
                        type="button"
                        onClick={() => {
                          void setQueuedTurnPaused(queued, false);
                        }}
                      >
                        Resume
                      </button>
                    ) : canPauseQueuedTurn(queued, Date.now(), ownerCanPauseQueuedTurns) ? (
                      <QueuedRowIconButton
                        label="Pause"
                        disabled={queuedRowActionIds.has(queued.id)}
                        onClick={() => {
                          void setQueuedTurnPaused(queued, true);
                        }}
                      >
                        <PauseIcon size={14} />
                      </QueuedRowIconButton>
                    ) : null}
                    <QueuedRowIconButton
                      label="Edit"
                      disabled={
                        queued.backendQueuePending
                        || composerDisabled
                        || queuedRowActionIds.has(queued.id)
                      }
                      onClick={() => {
                        // The compact editor restores plain text only. Keep
                        // review options and the owner's action together.
                        if (queued.reviewCommand) onOpenFull(thread);
                        else void editQueuedTurn(queued);
                      }}
                    >
                      <PencilIcon size={14} />
                    </QueuedRowIconButton>
                    <QueuedRowIconButton
                      label="Delete"
                      tone="danger"
                      disabled={
                        queued.backendQueuePending
                        || queuedRowActionIds.has(queued.id)
                      }
                      onClick={() => {
                        void deleteQueuedTurn(queued);
                      }}
                    >
                      <TrashIcon size={14} />
                    </QueuedRowIconButton>
                  </>
                }
              >
                <span className="composer__queued-label">
                  {queued.backendQueuePending
                    ? "Sending…"
                    : queued.paused
                    ? <QueuedRowPausedLabel />
                    : (
                      <QueuedRowPositionLabel
                        reorder={queuedReorder}
                        id={queued.id}
                        index={index}
                      />
                    )}
                </span>
                <span
                  className={[
                    "composer__queued-text",
                    queued.title ? "" : "composer__queued-text--raw",
                  ].filter(Boolean).join(" ")}
                >
                  {queued.title ?? <QueuedMessagePreview text={queuedTurnPreview(queued)} />}
                </span>
              </QueuedMessageInspector>
            </div>
          ))}
        </div>
        <span
          className="composer__queued-announcer"
          aria-live="polite"
          ref={queuedReorder.announcerRef}
        />

        {accessHold.notice}
        <MemoizedCompactComposer
          busy={session.threadBusy}
          quoteThreadKey={quoteThreadKey}
          canAttachLocalFiles={
            !federationTarget || !isRemoteFederationTarget(federationTarget)
          }
          canSteer={canSteer}
          steerBlockedReason={steerBlockedReason}
          disabled={composerDisabled || accessHold.blocked}
          draftRestore={draftRestore}
          draftScopeKey={composerScopeKey}
          draftStore={ownedComposerDraftStore}
          executionMode={threadExecutionMode}
          fetchLinearPastedImages={desktopApi?.fetchLinearPastedImages}
          getPathForFile={desktopApi?.getPathForFile}
          imagesSupported={imagesSupported}
          codexAudioSupported={thread.source === "codex" ? selectedModelOption?.supportsAudio === true : undefined}
          imagesUnsupportedLabel={imagesUnsupportedLabel}
          key={reviewComposerKey}
          mentionSources={mentionSources}
          modelSettings={modelSettings}
          normalizeImageForUpload={desktopApi?.normalizeImageForUpload}
          preserveImageBytes={federationTarget?.scope === "remote"}
          onAttachmentError={onAttachmentError}
          onDraftRestoreApplied={onDraftRestoreApplied}
          onInterrupt={onInterrupt}
          onSend={send}
          onSteer={steer}
          pastedImageMaxPatches={props.pastedImageMaxPatches}
          secondaryActions={secondaryActions}
          settingsMenu={settingsMenu}
          threadTitle={thread.title}
        />

        {reviewSetupOpen ? (
          <StarMapReviewSetup
            backend={backendSummary}
            busy={session.threadBusy}
            directories={navigationSources.directories}
            error={reviewError}
            nextStepSupported={supportsReviewNextStep(federationTarget, backendSummary?.capabilities.reviewContinuationOwner)}
            onCancel={closeReviewSetup}
            onSubmit={submitReviewSetup}
            reviewAutoFixDefault={props.reviewAutoFixDefault}
            submitting={reviewSubmitting}
            thread={thread}
          />
        ) : null}
      </div>
      {barTooltip.tooltipNode}
      {/* Portals to the body, so the card's clip and transform miss it. */}
      {fullAccessRiskDialog}
      <span
        aria-hidden="true"
        className="star-map-chat-card__resize"
        onPointerDown={(event) => beginDrag(event, "resize")}
        onPointerMove={continueDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={dropDrag}
      />
    </section>
  );
}
