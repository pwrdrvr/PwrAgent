import { ARCHIVE_UNDO_SUPERSEDED_MESSAGE } from "@pwragent/shared/contracts/normalized-app-server";
import { AppNoticeStack } from "../notifications/AppNoticeStack";
import type { AppNoticeToastNotice } from "../notifications/AppNoticeToast";
import { appNoticeReducer, INITIAL_APP_NOTICE_STATE } from "../notifications/app-notice-state";
import { detachedRestoreNotices } from "../workspace-recovery/detached-restore-notice";
import { useThreadActionUndo } from "../../lib/useThreadActionUndo";
import { useStarMapForeground } from "./useStarMapForeground";
import { PullRequestMergeProvider } from "../pr-status/pull-request-merge-context";
import {
  ThreadPrWatchIndicatorsContext,
  useThreadPrWatchIndicators,
} from "../pr-watches/useThreadPrWatchIndicators";
import { useThreadPrWatchActions } from "../pr-watches/useThreadPrWatchActions";
import {
  ThreadDependencyIndicatorsContext,
  useThreadDependencyIndicators,
  useThreadDependencyIndicatorsValue,
} from "../thread-dependencies/useThreadDependencyIndicators";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import {
  buildThreadIdentityKey,
  type NavigationIdentity,
  type NavigationReactionFacet,
  type NavigationReactionFilter,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  isNavigationReactionFilterActive,
  mergeNavigationReactionFacets,
  normalizeNavigationReactionFilter,
} from "@pwragent/shared/navigation-reaction-filter";
import {
  formatFederationPeerDisplayLabel,
  formatFederationPeerDisplayLabelParts,
  isRemoteFederationTarget,
  type FederationPeerSummary,
} from "@pwragent/shared/contracts/federation";
import {
  starMapProjectArrangementKey,
  starMapWorkspaceCardKey,
  STAR_MAP_LOAD_CARD_KEY,
  STAR_MAP_LOAD_CARD_POSITION_KEY,
  type StarMapWorkspaceAnchor,
} from "@pwragent/shared/contracts/star-map";
import { threadSeenWatermark } from "@pwragent/shared/inbox";
import {
  type PwrAgentStarMapErrorCode,
  type SetStarMapViewToolArgs,
  type StarMapFlightTarget,
  type StarMapThreadOpenMode,
  type StarMapThreadRef,
  type StarMapViewRect,
  type StarMapViewSurface,
} from "@pwragent/shared/contracts/star-map-tools";
import {
  ThreadProvidersContext,
  useStableThreadProviders,
} from "../navigation/provider-chip-visibility";
import { starMapThreadProviders } from "./star-map-thread-providers";
import { useStarMapProjectPages, starMapProjectResource } from "./useStarMapProjectPages";
import type { NavigationWindowResource } from "../../lib/navigation-window-queries";
import { navigationPageErrorCopy } from "../../lib/navigation-query-state";
import type { DesktopApi } from "../../lib/desktop-api";
import type { ComposerDraftStore } from "../composer/useComposerDraftStore";
import { SearchIcon } from "../../icons";
import { matchThreadJumpChord } from "../../lib/keyboard-accel";
import { chordLabelFor, useKeybindings } from "../../lib/keybindings-store";
import { useCelestialIcons } from "../../lib/useCelestialIcons";
import { useFederationHealth } from "../../lib/useFederationHealth";
import { SidebarSearchPopup } from "../navigation/SidebarSearchPopup";
import {
  type StarMapSessionKeys,
} from "./attention";
import {
  cardRiseDelays,
  cloudDetentRadius,
  computeCardSlots,
  computeStarMapLayout,
  generateStarField,
  STAR_MAP_CARD_GAP,
  STAR_MAP_CLOUD_TOP,
  STAR_MAP_ESTIMATED_CARD_HEIGHT,
  visibleCardCount,
  type StarMapCardSlot,
} from "./star-map-layout";
import {
  computeOrbitPlacement,
  galaxyArmPath,
  shouldPanOnWheel,
  shouldStartCanvasPan,
} from "./star-map-orbit";
import {
  buildInstanceClusters,
  cloudDropParentRequest,
  computeClusterCloud,
  emptyCloudMemory,
  PROJECT_MAX_CARDS_PER_GROUP,
  refitCluster,
  resolveCloudDrop,
  STAR_MAP_PROJECT_KEEPOUT,
  type StarMapClusterPlacement,
  type StarMapCloudMemory,
} from "./star-map-clusters";
import {
  addAttentionCounts,
  addFilterMatchCounts,
  countAttentionReactionFacets,
  countAttentionSignals,
  countFilterMatches,
  cycleFilterState,
  describeActiveFilters,
  readStoredFilterSelection,
  selectFilteredThreads,
  STAR_MAP_FILTERS,
  writeStoredFilterSelection,
  type StarMapFilterKey,
  type StarMapFilterSelection,
} from "./star-map-filters";
import {
  marqueeRect,
  rectIntersects,
  resolveResizeSnap,
  resolveSnap,
  type AlignmentGuide,
  type SnapRect,
  type SnapTarget,
} from "./star-map-snapping";
import { buildFederationTopology } from "./star-map-topology";
import {
  groupThreadsByProject,
  threadProjectKey,
  projectThreadOwner,
  type StarMapProjectMember,
} from "./star-map-projects";
import {
  computeProjectLayout,
  EMPTY_PROJECT_LAYOUT,
} from "./star-map-project-layout";
import { StarMapProjectBody } from "./StarMapProjectBody";
import { readRendererFederationTarget } from "../../lib/federation-window";
import { useBackendSummaries } from "../../lib/useBackendSummaries";
import { useSidebarOwnerBackends } from "../../lib/useSidebarOwnerBackends";
import {
  ThreadProviderCatalogsContext,
  useThreadProviderCatalogs,
} from "../../lib/thread-provider-label";
import { StarMapChatCard } from "./StarMapChatCard";
import { buildStarMapEventSubscriptions } from "./star-map-event-subscriptions";
import {
  StarMapContextCard,
  StarMapTerminalCard,
  STAR_MAP_TERMINAL_CARD_HEIGHT,
} from "./StarMapSatelliteCards";
import {
  chatCardGroupRect,
  chatCardEdgeToward,
  chatCardIsInView,
  dockContextRect,
  dockTerminalRect,
  resizeChatCardRect,
  tetherExitPoint,
  type ChatCardRect,
} from "./star-map-chat-card-geometry";
import type { StarMapCardMenuAction } from "./StarMapCardMenu";
import {
  resolveChatCardAnchorRect,
  starMapChatCardReactKey,
  useStarMapChatCards,
  type StarMapChatCardAnchorResolution,
} from "./useStarMapChatCards";
import { IntakeDialog, type IntakeDialogTarget } from "./IntakeDialog";
import {
  findStarMapIntakeRevealTarget,
  STAR_MAP_LOCAL_INSTANCE_PLACEHOLDER,
  type StarMapIntakeReveal,
} from "./star-map-intake-reveal";
import { StarMapRenameDialog } from "./StarMapRenameDialog";
import { useStarMapViewPublisher } from "./useStarMapViewPublisher";
import { useStarMapManager } from "./useStarMapManager";
import {
  useStarMapCommands,
  type StarMapFlightResponse,
  type StarMapHighlightResponse,
  type StarMapSetViewResponse,
} from "./useStarMapCommands";
import {
  readStoredPreferences,
  writeStoredPreferences,
  type StarMapViewPreferences,
} from "./star-map-preferences";
import {
  clampStarMapView,
  isOverviewZoom,
  isPointInView,
  MAX_ZOOM,
  MIN_ZOOM,
  overviewChromeScale,
  placeStarMapView,
  resolveRestoredStarMapView,
  serializeStarMapWorkspaceView,
  starMapSkyOffset,
  type StarMapContentBox,
  type StarMapView,
  type StarMapViewAnchorPoint,
} from "./star-map-view-geometry";
import {
  starMapFlightScale,
  starMapFramingScale,
  starMapViewFocusedOn,
  type StarMapFlightRect,
} from "./star-map-flight";
import { useStarMapFlight } from "./useStarMapFlight";
import { StarMapViewOptions } from "./StarMapViewOptions";
import { StarMapFilterChip } from "./StarMapFilterChip";
import { StarMapFilterMenu } from "./StarMapFilterMenu";
import {
  resolveFilterFit,
  type StarMapFilterFit,
} from "./star-map-filter-fit";
import { StarMapKeyHint } from "./StarMapKeyHint";
import {
  StarMapEdgeArrows,
  type StarMapEdgeArrowTarget,
} from "./StarMapEdgeArrows";
import { StarMapStackEdges } from "../stacks/StarMapStackEdges";
import {
  estimateStarMapEdgeLabelWidth,
  STAR_MAP_EDGE_BODY_HALF_EXTENT,
  type StarMapEdgeObstacle,
} from "./star-map-edge-arrows";
import { useStarMapCameraKeys } from "./useStarMapCameraKeys";
import { StarMapInstanceCard } from "./StarMapInstanceCard";
import { StarMapDiagnosticsListener } from "./StarMapDiagnosticsListener";
import {
  StarMapLoadCard,
  STAR_MAP_LOAD_CARD_HEIGHT,
} from "./StarMapLoadCard";
import { StarMapThreadCard } from "./StarMapThreadCard";
import {
  useStarMapArrangement,
  type StarMapCardOffset,
} from "./useStarMapArrangement";
import type { StarMapCardDrag } from "./useStarMapCardDrag";
import { useStarMapInstanceLoad } from "./useStarMapInstanceLoad";
import { useStarMapThreads } from "./useStarMapThreads";
import { useLocalStarMapThreads } from "./useLocalStarMapThreads";
import { useThreadDraftIndicators } from "../../lib/useThreadDraftIndicators";
import { BrandLockup } from "../chrome/BrandLockup";

/**
 * DOM-size backstop for a lane column, not a design limit: lanes pan and
 * zoom, so a column is free to run past the fold. A fleet of five instances
 * at this ceiling is already 200 mounted cards, which is the real reason to
 * stop somewhere; past it the `+N more` badge tells the truth.
 */
const LANE_MAX_CARDS_PER_INSTANCE = 40;
const STAR_COUNT = 130;
/** A new trackpad gesture begins after this much wheel-event silence. */
const WHEEL_GESTURE_IDLE_MS = 120;
/** Orbit clouds use a fixed card width; lanes narrow theirs to fit. */
const ORBIT_CARD_WIDTH = 200;
/**
 * Scope prefix for a project's cloud state.
 *
 * Cloud memory and the expanded set are keyed by the body a cloud hangs
 * off. A project's catch-all cloud is keyed by the project itself, so
 * without a prefix the two lenses would share entries for it.
 */
const PROJECT_CLUSTER_SCOPE = "project:";

function projectClusterScope(projectKey: string): string {
  return `${PROJECT_CLUSTER_SCOPE}${projectKey}`;
}

/** The expanded cluster keys belonging to one body, unprefixed. */
function expandedKeysForScope(
  expanded: ReadonlySet<string>,
  scopeId: string,
): Set<string> {
  const prefix = `${scopeId}::`;
  const keys = new Set<string>();
  for (const entry of expanded) {
    if (entry.startsWith(prefix)) keys.add(entry.slice(prefix.length));
  }
  return keys;
}

/**
 * Accessible name for a parent/child cloud's pill.
 *
 * Shared by both lenses so the two cannot drift, and counting rather than
 * interpolating a fixed plural: a parent with exactly one child is the
 * commonest shape there is, and "its 1 replies" is what a screen reader
 * would have said.
 */
function parentClusterSelectLabel(params: {
  label: string;
  threadCount: number;
}): string {
  const replies = Math.max(0, params.threadCount - 1);
  return `Select the ${params.label} thread and its ${replies} ${
    replies === 1 ? "reply" : "replies"
  }`;
}

/** Breathing room past the longest column / widest lane when panning. */
const LANE_CANVAS_PADDING = 120;
/**
 * Where an orbit load card parks: above the body, clear of the largest
 * body's keepout. Fixed rather than ring-derived so it cannot depend on how
 * many thread cards the rings hold.
 */
const ORBIT_LOAD_CARD_DY = -150;
/**
 * Paint layers inside one cloud. `.star-map__cloud` is positioned with a
 * z-index, so it opens a stacking context and these values are local to
 * one instance's cards.
 *
 * Thread cards take 0..n by stack position, and n is NO LONGER BOUNDED —
 * a cloud expands as far as the operator asks — so everything that must
 * paint above the stack is pinned well clear of it rather than derived
 * from a card cap. Deriving the load card's layer from the lane cap is
 * exactly how it ended up underneath the 50th card, and the CSS hover
 * raise (which must also clear the stack) had the same bug: a hovered
 * card was pushed BELOW its neighbours instead of above them.
 *
 * `.star-map__cluster-label` / `-overflow` (chrome) and
 * `.star-map-card-shell:hover` live in app.css and are pinned to these
 * numbers by star-map-z-layers.test.ts.
 */
export const STAR_MAP_CARD_MAX_Z = 4000;
export const STAR_MAP_CLOUD_CHROME_Z = 5000;
export const STAR_MAP_CARD_HOVER_Z = 6000;
const STAR_MAP_LOAD_CARD_Z = 7000;
/**
 * Chat cards float above the map chrome (close button, filters, view
 * options) so a card being read is never underneath a control strip.
 */
const STAR_MAP_CHAT_CARD_BASE_Z = 40;
/**
 * The dot at each end of a chat tether, where the line clears its card.
 * Also sets how far the exit point is pushed out (plus the 1px border) so
 * a dot is never half-hidden under the card it belongs to.
 */
const TETHER_ANCHOR_RADIUS = 3;
/**
 * How close an edge has to come before it latches, in SCREEN pixels so the
 * pull feels identical at every zoom. Wide enough to catch a deliberate
 * near-miss, tight enough that a card never latches to something the
 * operator was not aiming at.
 */
const SNAP_THRESHOLD_PX = 6;
/**
 * Ignore objects beyond this SCREEN-space edge distance. Alignment along one
 * axis alone is not enough: without this bound a card can latch to a matching
 * edge on the other side of the galaxy and draw a guide across the map.
 */
const SNAP_PROXIMITY_PX = 96;
const THREAD_SNAP_TARGET_TYPES = ["thread-card"] as const;
const CHAT_SNAP_TARGET_TYPES = ["chat-card"] as const;
/**
 * How far a press on empty canvas may travel and still count as a click
 * that clears the selection, rather than a pan the operator abandoned.
 */
const CANVAS_CLICK_SLOP_PX = 4;

/**
 * How long a card picked from the ⌘K palette wears its "here it is" ring.
 * Long enough to find with the eye after the flight lands, short enough
 * that it does not read as a state the card is now in.
 */
const STAR_MAP_LOCATED_MS = 1_600;

/**
 * How long a pending flight waits for its card to be laid out.
 *
 * A summon usually produces geometry on the next render; a remote thread
 * whose instance has no body on the map never will. Giving up quietly
 * beats a destination that sits armed until some unrelated snapshot
 * happens to satisfy it.
 */
const STAR_MAP_SUMMON_TIMEOUT_MS = 2_000;
/**
 * How long a just-created thread has to show up in a feed before the intake
 * reveal is abandoned. Longer than a summon, because this waits on a
 * poll-driven refresh (and, for a remote [+], on federation) rather than on
 * a layout pass that has already been scheduled.
 */
const STAR_MAP_INTAKE_REVEAL_TIMEOUT_MS = 30_000;

/**
 * How long an Agent's flight waits for a thread the map had not loaded.
 * One exact-row read, not a poll, so far shorter than an intake reveal -
 * and shorter than the main process's own wait for the map's answer, so
 * the Agent hears why the flight failed rather than a timeout.
 */
const STAR_MAP_AGENT_FLIGHT_LOAD_TIMEOUT_MS = 10_000;

/** A failed answer, which is a valid answer to any command. */
function agentCommandFailure(
  code: PwrAgentStarMapErrorCode,
  message: string,
): { ok: false; error: { code: PwrAgentStarMapErrorCode; message: string } } {
  return { ok: false, error: { code, message } };
}

/** The box around every placed rect, or undefined when none is placed. */
function boundsOfRects(
  rects: readonly (StarMapViewRect | undefined)[],
): StarMapFlightRect | undefined {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const rect of rects) {
    if (!rect) continue;
    left = Math.min(left, rect.x);
    top = Math.min(top, rect.y);
    right = Math.max(right, rect.x + rect.width);
    bottom = Math.max(bottom, rect.y + rect.height);
  }
  return left === Infinity
    ? undefined
    : { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * Which instance owns a thread: the peer that stamped it, or this one.
 *
 * Resolved on demand rather than captured, because `localInstanceId` is
 * the placeholder `"local"` until federation health lands — anything that
 * remembers the answer from before that moment is pointing at a cloud
 * that no longer exists.
 */
function threadOwnerInstanceId(
  thread: NavigationThreadSummary,
  localInstanceId: string,
): string {
  const target = thread.federation?.ref.target;
  return target && isRemoteFederationTarget(target)
    ? target.instanceId
    : localInstanceId;
}

/**
 * A thread's card geometry, whichever instance is showing it.
 *
 * Card keys are `instanceId::threadKey` and the instance half moves under
 * us (see `threadOwnerInstanceId`), so the lookup matches on the thread
 * half — the same suffix match `openThread` and the chat tethers use. A
 * thread is only ever drawn once: the local cloud takes locally-owned
 * threads only, so a pinned remote row cannot double up.
 */
function rectForThreadKey(
  rects: ReadonlyMap<string, SnapRect>,
  threadKey: string,
): SnapRect | undefined {
  for (const [key, rect] of rects) {
    if (key.endsWith(`::${threadKey}`)) return rect;
  }
  return undefined;
}

const STAR_FIELD = generateStarField(STAR_COUNT);

/**
 * Static sky behind the live map.
 *
 * The map re-renders whenever active-thread state advances. Keeping the 130
 * circles behind a memo boundary means React does not reconcile a decorative
 * subtree on every streamed update. The stars intentionally do not twinkle:
 * 130 independent SVG opacity animations kept Chromium painting continuously
 * even when the operator was not touching the map.
 *
 * The field is one viewport-sized tile drawn four times, 2×2, and the whole
 * sky is what `paintView` slides for the parallax — the map moves, and the
 * stars follow it a fraction of the way. Tiling is what makes that safe:
 * wrapped to one tile (`starMapSkyOffset`), the sky covers the window at
 * every offset, so no pan can ever drag a bare edge into view. Only the
 * parent's `paintView` writes the offset, through the ref, so this subtree
 * still never re-renders for a view change.
 */
const StarMapSky = memo(function StarMapSky(props: {
  ref: RefObject<SVGSVGElement | null>;
}) {
  // SVG ids are document-wide, and `<use>` resolves against the document:
  // a second map in the same document would otherwise borrow — or, once
  // the first unmounted, lose — this one's tile. React's id is wrapped in
  // punctuation that is legal in an `id` but not worth trusting in a
  // fragment reference, so only its alphanumerics are kept.
  const tileId = `star-map-sky-tile-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const tileHref = `#${tileId}`;
  return (
    <svg
      ref={props.ref}
      className="star-map__sky"
      viewBox="0 0 200 200"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <defs>
        <g id={tileId}>
          {STAR_FIELD.map((star, index) => (
            <circle
              key={index}
              className="star-map__star"
              cx={star.x}
              cy={star.y}
              r={star.radius * 0.08}
              fillOpacity={star.opacity}
            />
          ))}
        </g>
      </defs>
      <use href={tileHref} x={0} y={0} />
      <use href={tileHref} x={100} y={0} />
      <use href={tileHref} x={0} y={100} />
      <use href={tileHref} x={100} y={100} />
    </svg>
  );
});

/**
 * One card a menu action is about. The thread alone is not enough: the
 * same thread can be shown under more than one instance's cloud, and the
 * owning instance is what says which cloud has to refresh afterwards.
 */
type StarMapCardTarget = {
  instanceId: string;
  thread: NavigationThreadSummary;
};

/**
 * A title the operator changed from a card, before any feed has echoed it.
 * Both halves are needed: `applied` is what the card shows, and `previous`
 * is what the release watches for — see `renamedTitles`.
 */
type StarMapOptimisticTitle = {
  applied: string;
  previous: string;
};

/**
 * What one card's menu acts on: every target, and the subset an unread
 * action applies to. Resolved together because both are answers to the
 * same question — which cards is this menu about — and splitting them
 * put a per-card `filter` back in the render path.
 */
type StarMapCardTargets = {
  all: readonly StarMapCardTarget[];
  unseen: readonly StarMapCardTarget[];
};

const NO_CARD_TARGETS: readonly StarMapCardTarget[] = [];

type StarMapScreenProps = {
  composerDraftStore?: ComposerDraftStore;
  desktopApi?: DesktopApi;
  /** Explicit fixture rows. Native windows obtain local rows from bounded owner queries. */
  localThreads?: readonly NavigationThreadSummary[];
  sessionKeys: StarMapSessionKeys;
  /**
   * Threads with unsent composer text in THIS window, keyed by
   * `buildThreadIdentityKey`. Applies to remote cards too — unlike
   * `sessionKeys`, a draft is local state and needs no peer to confirm it.
   */
  draftThreadKeys?: Record<string, boolean>;
  /** Fallback label for the local instance card (instanceLabel setting). */
  localInstanceLabel?: string;
  /** Open a local thread in the main window's full thread view. */
  onOpenLocalThread: (thread: NavigationThreadSummary) => void;
  /** Clear unread state after a chat card's reply reaches its backend. */
  onUserRepliedToThread?: (
    thread: NavigationThreadSummary,
  ) => void | Promise<void>;
  /** The local instance card's open action: focus the main window. */
  onFocusLocalInstance: () => void;
  /** Refresh the App's navigation snapshot (after intake creates locally). */
  onRefreshLocalThreads?: () => Promise<void>;
  /** Settings -> Pricing, for the chat cards' context satellites. */
  pricingDisplayOptions?: { codexCredits: boolean; usd: boolean };
  pastedImageMaxPatches?: number;
  /** Settings -> General -> Reviews: whether a new review panel opens with Auto-fix on. */
  reviewAutoFixDefault?: boolean;
  /**
   * Whether Git settings let Auto-fix run here, so a PR card's Auto-fix row
   * claims a wake only where main can dispatch one. Undefined until the
   * settings load.
   */
  prAutoFixAvailable?: boolean;
  threadPricingSummaryEnabled?: boolean;
  /**
   * Which surface this is, for the published view snapshot. The map is its
   * own window today; the field survives because it once was a layer in the
   * main shell and the registry keys published views per renderer either way.
   */
  surface?: StarMapViewSurface;
};

/**
 * The Star Map mission-control surface: every federation instance as a
 * celestial body on a star field, hub-and-spoke health links arcing
 * between them, and each instance's attention threads flowing down its
 * own lane. The antithesis of the left-bar thread list - pick a machine,
 * see what needs review.
 */
/**
 * What a Projects-lens card's position is measured FROM, given whatever
 * offset it carries.
 *
 * A hand-placed card measures from its cloud's CENTRE, so it rides with
 * the cloud through a re-fit while the seats reflow around it; an
 * untouched one sits at its seat. The rule has to hold identically for the
 * card's own `baseSlot`, its rect, and the snap the drag runs against —
 * three readers that painting and hit-testing require to agree.
 */
function projectBaseSlot(
  seat: { slot: StarMapCardSlot; center: { x: number; y: number } },
  offset: StarMapCardOffset | undefined,
): StarMapCardSlot {
  return offset ? { dx: seat.center.x, dy: seat.center.y } : seat.slot;
}

export function StarMapScreen(props: StarMapScreenProps) {
  const active = useStarMapForeground();
  const jumpChord = chordLabelFor(useKeybindings(), "navigation.jump_to_thread");
  const layerRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const skyRef = useRef<SVGSVGElement>(null);
  // The two always-on readouts the edge arrows have to route around.
  const keyHintRef = useRef<HTMLDivElement>(null);
  const selectionBarRef = useRef<HTMLDivElement>(null);
  const { health } = useFederationHealth({ desktopApi: props.desktopApi, enabled: active, suspended: !active });
  const celestialIcons = useCelestialIcons({ desktopApi: props.desktopApi });
  const [filterSelection, setFilterSelection] =
    useState<StarMapFilterSelection>(() => readStoredFilterSelection());
  const [reactionFilter, setReactionFilter] =
    useState<NavigationReactionFilter | undefined>(undefined);
  const handleReactionFilterChange = useCallback(
    (next: NavigationReactionFilter | undefined) => {
      setReactionFilter(normalizeNavigationReactionFilter(next));
    },
    [],
  );
  const [viewportSize, setViewportSize] = useState<{
    width: number;
    height: number;
  }>({ width: 1280, height: 800 });
  /**
   * The viewport size as `paintView` sees it. The sky's parallax wraps to
   * the viewport, and `paintView` runs on gesture frames outside React, so
   * it reads the measurement from a ref rather than closing over state and
   * changing identity — and every gesture's captured copy of it — on resize.
   * Written by the measure below, in the same call that sets the state.
   */
  const viewportSizeRef = useRef(viewportSize);
  const [intakeTarget, setIntakeTarget] = useState<IntakeDialogTarget>();
  // The card whose title the rename dialog is editing. The whole target,
  // not just an id: the rename call needs the owning instance to route
  // and to refresh, exactly like every other card action.
  const [renameTarget, setRenameTarget] = useState<StarMapCardTarget>();
  // Which instance the operator is focused on. Selection is deliberately
  // view-local and unsynced: it is a "where am I looking" gesture, not a
  // property of the fleet the way card placement is.
  const [selectedInstanceId, setSelectedInstanceId] = useState<string>();
  // Thread keys that just bubbled in via intake or a ⌘K summon — they wear
  // the entrance animation until the timer clears them.
  const [enteringThreadKeys, setEnteringThreadKeys] = useState<Set<string>>(
    new Set(),
  );
  /**
   * The entrance timers, by thread key. Owned here so an unmount cancels
   * them: a timer that outlives the screen calls a setter on a dead fiber,
   * and after test teardown that setter runs with no `window` at all.
   */
  const enteringTimersRef = useRef(new Map<string, number>());
  useEffect(() => {
    const timers = enteringTimersRef.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);
  /**
   * Play the arrival animation for a card that was not on the map a moment
   * ago. Shared by intake (a thread that did not exist) and the ⌘K summon
   * (a thread the lens was not drawing): both are a card appearing where
   * there was sky, and a card that simply blinks into a cloud reads as a
   * rendering glitch rather than as an arrival.
   */
  const markThreadEntering = useCallback((threadKey: string) => {
    setEnteringThreadKeys((current) => new Set(current).add(threadKey));
    // A second mark for the same card restarts its window rather than
    // letting the first mark's timer cut the second arrival short.
    const timers = enteringTimersRef.current;
    window.clearTimeout(timers.get(threadKey));
    timers.set(
      threadKey,
      window.setTimeout(() => {
        timers.delete(threadKey);
        setEnteringThreadKeys((current) => {
          const next = new Set(current);
          next.delete(threadKey);
          return next;
        });
      }, 2_000),
    );
  }, []);
  /** Open state of the ⌘K palette. */
  const [jumpOpen, setJumpOpen] = useState(false);
  /**
   * Threads the operator summoned from the ⌘K palette, by identity key.
   *
   * A search that flies the camera to a card the map is not drawing lands
   * on empty sky, and every lens has at least three ways to not draw one: a
   * filter chip that excludes it, a per-cloud cap that folds it into "+N
   * more", and a peer feed this window has not caught up with. So a pick
   * summons the card — the summary rides along so it can be merged into its
   * instance's cloud even in that last case — and `selectFilteredThreads`
   * seats it ahead of the caps and outside the chips.
   *
   * Deliberately the SUMMARY alone, with no instance id captured beside it:
   * the local instance's durable id only arrives with federation health,
   * and a pick made before it lands would file the card under the
   * placeholder `"local"` cloud, which stops existing the moment health
   * arrives. See the selection-drop effect below for the same hazard. The
   * owning instance is resolved where the merge happens instead.
   *
   * View-local and unsynced, like the selection and the expanded clouds: it
   * is "what I went looking for in this window", not a property of the
   * fleet. It lasts for the life of the window, which is the same lifetime
   * as the search that produced it.
   */
  const [summonedThreads, setSummonedThreads] = useState<
    ReadonlyMap<string, NavigationThreadSummary>
  >(new Map());
  const summonedKeys = useMemo(
    () => new Set(summonedThreads.keys()),
    [summonedThreads],
  );
  /**
   * Threads the operator archived from a card whose snapshot has not
   * caught up yet. Hidden immediately — a remote instance's feed refreshes
   * on its own cadence, and an Archive click that visibly does nothing for
   * ten seconds reads as broken. Restored on failure; released once the
   * thread leaves its source feed for real.
   */
  const [archivedThreadKeys, setArchivedThreadKeys] = useState<Set<string>>(
    new Set(),
  );
  /**
   * Titles the operator just changed, held until a feed moves off the one
   * the rename replaced. Same reasoning as `archivedThreadKeys`: a peer's
   * feed refreshes on its own cadence, and a card still wearing its old
   * title reads as a rename that quietly failed. Dropped on failure.
   *
   * `previous` is what makes the release safe. Releasing on "the feed
   * reports MY title" would pin the card forever the moment anything else
   * renamed the same thread — another window, or the backend retitling it
   * — because the feed would then report a third title this window never
   * matches against. Holding the replaced title instead means any move off
   * it, to my name or to someone else's, hands the card back to the feed.
   */
  const [renamedTitles, setRenamedTitles] = useState<
    ReadonlyMap<string, StarMapOptimisticTitle>
  >(() => new Map());
  const [remoteRefreshNonce, setRemoteRefreshNonce] = useState(0);
  // Cards vary in height with their chip rows, so lanes stack from real
  // measurements - a fixed pitch clipped tall cards mid-glyph.
  const [cardHeights, setCardHeights] = useState<Map<string, number>>(
    new Map(),
  );
  const cardResizeObserverRef = useRef<ResizeObserver | null>(null);
  const observedCardElementsRef = useRef(new Map<HTMLElement, string>());
  const [preferences, setPreferences] = useState<StarMapViewPreferences>(
    readStoredPreferences,
  );
  const chatCards = useStarMapChatCards({ desktopApi: props.desktopApi });
  /**
   * Project clouds the operator expanded past the per-group cap, keyed
   * `instanceId::clusterKey`. View-local like the selection: how much of a
   * cloud is unfolded is a "what am I looking at" gesture, not fleet state.
   */
  const [expandedClusters, setExpandedClusters] = useState<Set<string>>(
    new Set(),
  );
  /**
   * Last cloud layout per instance. Held in a ref rather than state: it is
   * an output of the layout that the next layout reads back, so writing it
   * must not itself schedule a render. See `StarMapCloudMemory`.
   */
  const cloudMemory = useRef(new Map<string, StarMapCloudMemory>());
  /**
   * The same, per project key, for the Projects lens. Kept in its own map
   * rather than sharing one keyed space: a project pools threads from every
   * instance, so its clouds are a different set of clouds even when a
   * project key and an instance id could not collide.
   */
  const projectCloudMemory = useRef(new Map<string, StarMapCloudMemory>());
  // Orbit places bodies on a canvas larger than the window, so the surface
  // pans and zooms rather than compressing the map to fit.
  const [view, setView] = useState({ x: 0, y: 0, scale: 1 });
  /**
   * Where the view is *right now*, which is not always what React state
   * says.
   *
   * Both direct-manipulation gestures — the pointer drag and the keyboard
   * camera — write the canvas transform by hand on an animation frame and
   * only commit to state when the gesture ends, because a `setView` per
   * frame re-renders every card on the map to move one transform. That
   * leaves a window where `view` is stale, and every writer has to agree on
   * a single live value or they fight: the keyboard camera used to keep a
   * private copy, so a pinch mid-flight was computed from the pre-flight
   * base and then thrown away on landing, and `0` (reset view) mid-flight
   * did nothing at all.
   *
   * So this ref is the one source of truth for "where is the view", and
   * `paintView` / `commitView` below are the only ways to move it.
   */
  const viewRef = useRef(view);
  /**
   * Set once the operator pans or zooms. From then on the view is theirs:
   * nothing that merely changes the map's contents may move it.
   */
  const operatorMovedViewRef = useRef(false);
  /**
   * The view the most recent in-flight canvas pan is measuring its pointer
   * travel from, or undefined when no drag is running. Anything that moves
   * the view under the drag has to move this with it (see `viewAnchorRef`)
   * — in place, since the drag itself holds the same object.
   */
  const panBaseRef = useRef<StarMapView | undefined>(undefined);
  /** Latest rendered layout so stale gesture closures from a prior lens bail out. */
  const activeLayoutRef = useRef<StarMapViewPreferences["layout"]>(
    preferences.layout,
  );
  activeLayoutRef.current = preferences.layout;
  /** Visible anchor bodies tagged with their layout for view serialization. */
  const viewRestoreAnchorsRef = useRef<{
    layout: StarMapViewPreferences["layout"];
    anchors: readonly StarMapViewAnchorPoint[];
  }>({ layout: preferences.layout, anchors: [] });
  /** Current lens anchor resolver, populated during render for view restore. */
  const resolveWorkspaceAnchorRef = useRef<
    ((anchor: StarMapWorkspaceAnchor) => StarMapChatCardAnchorResolution | null | undefined)
    | undefined
  >(undefined);

  /**
   * Whoever wants to know about a view write the moment it is painted,
   * committed or not. Today that is the edge arrows: they sit in screen
   * space over the map, and the transform string on the canvas is the
   * only other record of a gesture frame. Pinged from `paintView`, so a
   * subscriber sees exactly the frames the canvas does — no more, and no
   * frame late.
   */
  // Lazily, not `useRef(new Set())`: a ref's argument is evaluated on every
  // render and discarded on all but the first, and this is the map's hottest
  // component — a pinch alone would allocate 60-120 throwaway Sets a second
  // on the very render path `paintView` exists to keep cheap.
  const viewListenersRef = useRef<Set<() => void> | undefined>(undefined);
  const subscribeToLiveView = useCallback((listener: () => void) => {
    const listeners = (viewListenersRef.current ??= new Set());
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  const readLiveView = useCallback(() => viewRef.current, []);
  /**
   * The window box as the live path sees it, for the same reason
   * `readLiveView` exists: the edge arrows are placed against BOTH, and
   * reading one from a ref and the other from React state left them
   * positioning against the previous window for a frame after every
   * resize step — arrows trailing the window edge through a drag-resize.
   */
  const readLiveViewport = useCallback(() => viewportSizeRef.current, []);

  /**
   * Move the view without telling React. For gesture frames: writes the
   * live ref and the transform, so the next frame of any writer composes
   * on top of it rather than on a stale base.
   */
  const paintView = useCallback((next: StarMapView) => {
    viewRef.current = next;
    const canvas = canvasRef.current;
    if (canvas) {
      canvas.style.transform =
        `translate(${next.x}px, ${next.y}px) scale(${next.scale})`;
    }
    // The sky follows a fraction of the way behind the canvas. Written as
    // custom properties rather than a transform so the stylesheet owns the
    // transform and reduced motion can pin the sky in CSS alone.
    const sky = skyRef.current;
    if (sky) {
      const offset = starMapSkyOffset({
        view: next,
        viewport: viewportSizeRef.current,
      });
      sky.style.setProperty("--star-map-sky-x", `${offset.x}px`);
      sky.style.setProperty("--star-map-sky-y", `${offset.y}px`);
    }
    // Copied before iterating: a listener is free to unsubscribe from
    // inside its own notification (React does exactly that when the
    // overlay unmounts mid-frame), and mutating the Set under its own
    // iterator is how that turns into a skipped listener.
    const listeners = viewListenersRef.current;
    if (listeners?.size) for (const listener of [...listeners]) listener();
  }, []);

  /**
   * Move the view and tell React. For anything that ends a gesture or
   * happens outside one — `view.scale` feeds the card-drag detent and the
   * overlay stroke widths, so it cannot stay stale indefinitely.
   *
   * Paints as well as commits: React skips the style write when its own
   * last-rendered transform already equals the new one, which is exactly
   * the case after a run of hand-written frames. Committing alone would
   * leave the DOM showing the gesture's last frame.
   */
  const commitView = useCallback(
    (next: StarMapView) => {
      paintView(next);
      setView(next);
    },
    [paintView],
  );
  const commitViewAndPersist = useCallback(
    (next: StarMapView) => {
      // Ignore a stale gesture-settle closure from a previous layout (such as
      // a wheel-idle cleanup or pointer drag ending after a lens switch):
      // `next` and `viewRestoreAnchorsRef` now belong to the new layout, so
      // persisting under the closed-over `preferences.layout` would write a
      // mismatched anchor kind and overwrite the new lens's live view.
      if (activeLayoutRef.current !== preferences.layout) return;
      commitView(next);
      const anchors =
        viewRestoreAnchorsRef.current.layout === preferences.layout
          ? viewRestoreAnchorsRef.current.anchors
          : [];
      chatCards.commitView(
        preferences.layout,
        serializeStarMapWorkspaceView({
          view: next,
          viewport: viewportSizeRef.current,
          anchors,
        }),
      );
    },
    [chatCards, commitView, preferences.layout],
  );
  /**
   * ⌘K flies the camera; the operator's own hands outrank it.
   *
   * Same live-view contract as the keyboard camera: the flight paints
   * frames onto the canvas transform and commits on landing, and every
   * other writer cancels it before it starts (see `abortFlight`), so two
   * writers are never integrating against the same ref at once.
   */
  const flight = useStarMapFlight({
    liveViewRef: viewRef,
    onPaint: paintView,
    onCommit: commitViewAndPersist,
  });
  /**
   * The thread a pick is travelling to, by identity key.
   *
   * A pick cannot fly on the spot: a summoned card has no geometry until
   * the lens has laid it out, which is a render away at least. So the pick
   * records the destination and the effect below leaves as soon as the
   * layout produces a rect for it.
   *
   * The THREAD key, not the card key: a card key names its owning instance,
   * and the local instance's id changes from `"local"` to its durable value
   * when federation health lands. Rects are matched by suffix instead — the
   * same thing `openThread` and the chat tethers already do, and for the
   * same reason.
   */
  const [pendingFlight, setPendingFlight] = useState<string | undefined>();

  const abortFlight = useCallback(() => {
    setPendingFlight(undefined);
    flight.cancel();
  }, [flight]);

  const orbitMode = preferences.layout === "orbit";
  /**
   * Pulled far enough out that cards are unreadable. The map draws named
   * clouds instead — legible at a glance, and a few DOM nodes instead of
   * every card in the fleet.
   */
  const overview = isOverviewZoom(view.scale);
  const chromeScale = overviewChromeScale(view.scale);
  /** Projects as suns: threads pooled across instances, one body per repo. */
  const projectsMode = preferences.layout === "projects";
  /**
   * Lanes hang from the top: bodies sit at a fixed y and their columns grow
   * downward, so a tall canvas has to open at the top edge. Centring it — as
   * the radial lenses want — would open the map already scrolled past the
   * stars and the instance bodies.
   */
  const topAnchoredView = !orbitMode && !projectsMode;

  // Focus the layer on mount so the camera keys and the Escape
  // selection-unwind work without the operator clicking into the map
  // first.
  useEffect(() => {
    layerRef.current?.focus();
  }, []);

  // The constellation lays out in pixels of the real viewport, not
  // percentages - lanes need true widths to guarantee cards never overlap.
  useLayoutEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        // A resize changes the tile the sky's parallax wraps to. Re-wrapped
        // here, synchronously in the observer callback, rather than in an
        // effect off the state below: the observer runs after layout and
        // before paint, while the state commit lands a frame later, and a
        // stale wrap from a wider window leaves the sky short of the new
        // right or bottom edge for that frame.
        viewportSizeRef.current = { width: rect.width, height: rect.height };
        // A COPY, not the live object: `paintView` notifies the live-view
        // subscribers, and they compare snapshots by identity. Handed the
        // same object back they would correctly conclude the view had not
        // moved — and the edge arrows, which are placed against the window
        // as well as the view, would keep last frame's rail until the state
        // commit below landed a frame later.
        paintView({ ...viewRef.current });
        setViewportSize((current) =>
          current.width === rect.width && current.height === rect.height
            ? current
            : { width: rect.width, height: rect.height },
        );
      }
    };
    measure();
    // jsdom has no ResizeObserver; the initial measure still runs there.
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [paintView]);

  // Card height changes are driven by the browser's layout observer rather
  // than a synchronous offsetHeight sweep after every render. Active threads
  // can update many times a second; forcing layout for every visible card on
  // each update was enough to keep the renderer hot while the map sat idle.
  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observedCardElements = observedCardElementsRef.current;
    const observer = new ResizeObserver((entries) => {
      const measured = new Map<string, number>();
      for (const entry of entries) {
        const element = entry.target as HTMLElement;
        // Ignore a notification queued before this card was unobserved.
        const key = observedCardElements.get(element);
        const height = entry.borderBoxSize[0]?.blockSize
          ?? entry.contentRect.height;
        if (key && height > 0) measured.set(key, height);
      }
      if (measured.size === 0) return;
      setCardHeights((current) => {
        if (
          [...measured].every(([key, height]) => current.get(key) === height)
        ) {
          return current;
        }
        const next = new Map(current);
        for (const [key, height] of measured) next.set(key, height);
        return next;
      });
    });
    cardResizeObserverRef.current = observer;
    return () => {
      observer.disconnect();
      cardResizeObserverRef.current = null;
      observedCardElements.clear();
    };
  }, []);

  // Reconcile observer membership after React adds or removes cards. This
  // queries the small mounted card set but deliberately reads no geometry;
  // ResizeObserver delivers the initial and subsequent border-box sizes after
  // layout without turning each live-state render into a forced reflow.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const root = viewportRef.current;
    const observer = cardResizeObserverRef.current;
    if (!root || !observer) return;
    const present = new Set<HTMLElement>();
    const presentKeys = new Set<string>();
    for (const element of root.querySelectorAll<HTMLElement>(
      "[data-thread-key]",
    )) {
      const key = element.dataset.threadKey;
      if (!key) continue;
      present.add(element);
      presentKeys.add(key);
      if (observedCardElementsRef.current.get(element) === key) continue;
      observer.unobserve(element);
      observedCardElementsRef.current.set(element, key);
      observer.observe(element);
    }

    const removedKeys = new Set<string>();
    for (const [element, key] of observedCardElementsRef.current) {
      if (present.has(element)) continue;
      observer.unobserve(element);
      observedCardElementsRef.current.delete(element);
      if (!presentKeys.has(key)) removedKeys.add(key);
    }
    if (removedKeys.size > 0) {
      setCardHeights((current) => {
        if (![...removedKeys].some((key) => current.has(key))) return current;
        const next = new Map(current);
        for (const key of removedKeys) next.delete(key);
        return next;
      });
    }
  });

  const startCanvasPan = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if (!shouldStartCanvasPan(event.target)) return;
    // A hand on the map outranks a flight in progress: the operator gets
    // the view back where they grabbed it, not where the flight was going.
    abortFlight();
    // A press on bare sky is also how the operator LEAVES a terminal or a
    // chat composer. The pan's preventDefault below suppresses the
    // browser's default focus change, so without this the shell kept
    // focus, the flight guard kept seeing keys aimed at text, and there
    // was no way to fly again short of Escape-ing the whole map. Focus
    // moves to the layer, which is where the map's own keys listen.
    layerRef.current?.focus();
    // Shift sweeps a fresh selection, Cmd/Ctrl extends the one already
    // there; everything else pans.
    if (event.shiftKey) {
      startMarquee(event, "replace");
      return;
    }
    if (event.metaKey || event.ctrlKey) {
      startMarquee(event, "add");
      return;
    }
    // A press on empty space that never travels is a click, and a click on
    // nothing drops the selection. Watched separately from the pan below so
    // the two gestures stay independent.
    watchForCanvasClick(event);
    const canvas = canvasRef.current;
    const viewport = viewportRef.current;
    if (!canvas) return;
    event.preventDefault();
    viewport?.classList.add("is-panning");
    const startX = event.clientX;
    const startY = event.clientY;
    // Scale is captured for the whole gesture. A pinch mid-drag moves the
    // live transform out of step with it until pointerup re-reads the real
    // scale from state; the drag has always worked this way.
    // Read from the live ref, not React state: a keyboard flight may have
    // moved the view since the last commit.
    //
    // The base is applied to the pointer's travel rather than baked into
    // an absolute position, and the ref points at it, because the base can
    // move under a drag: a relayout that shifts the map's anchor steps the
    // view to hold the map still (see `viewAnchorRef`) and steps this with
    // it, where a base captured by value would recompute over the top of
    // that on the next frame and put the jump back.
    //
    // This drag reads its own object rather than the ref, so a second
    // pointer starting its own pan — two fingers on a touchscreen — leaves
    // this one measuring from where IT was pressed instead of inheriting
    // the newer drag's base and re-adding its own travel to it.
    const base = { ...viewRef.current };
    panBaseRef.current = base;
    /** Pointer travel since the press. Applied to the live base. */
    let travelX = 0;
    let travelY = 0;
    let frame = 0;
    /**
     * Read at use, not captured: a cloud arriving mid-drag resizes the
     * canvas, and clamping against the size the map had at pointerdown
     * would pull the view in against bounds that no longer exist.
     */
    const bounds = () => ({
      canvas: canvasBoundsRef.current,
      viewport: viewportSizeRef.current,
    });
    /** Where the drag wants the view, unclamped. Both writers clamp it. */
    const dragged = (): StarMapView => ({
      scale: base.scale,
      x: base.x + travelX,
      y: base.y + travelY,
    });
    const move = (pointerEvent: globalThis.PointerEvent) => {
      travelX = pointerEvent.clientX - startX;
      travelY = pointerEvent.clientY - startY;
      // Ownership from the first travel, not from the release: a cloud can
      // arrive while the drag is still running, and until the view is the
      // operator's the auto-centre answers that by re-placing the view they
      // are in the middle of setting. `stop` sets it too, for the flick
      // that commits before any frame has run.
      operatorMovedViewRef.current = true;
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          // Clamped per frame, not only on release: the drag writes the
          // transform straight onto the canvas, so an unclamped live path
          // would let the map leave the window and then jump back on
          // pointerup when the clamped state landed.
          paintView(clampStarMapView({ view: dragged(), ...bounds() }));
        });
      }
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      viewport?.classList.remove("is-panning");
      operatorMovedViewRef.current = true;
      // Clamps the raw pointer position independently of the frame above,
      // rather than committing whatever that frame happened to compute.
      // The committed value is what every later gesture builds on, so it
      // has to be in bounds on its own account — and a flick released
      // before any frame ran still commits where the pointer actually
      // ended up.
      const landed = dragged();
      // Only if this drag is still the current one: a second pointer may
      // have taken the ref, and its pan is not this one's to end.
      if (panBaseRef.current === base) panBaseRef.current = undefined;
      commitViewAndPersist(
        clampStarMapView({
          // Scale from the live view, not the base: a pinch mid-drag is
          // the one part of the gesture the base does not own.
          view: { ...viewRef.current, x: landed.x, y: landed.y },
          ...bounds(),
        }),
      );
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
  };

  const cycleFilter = useCallback((key: StarMapFilterKey) => {
    setFilterSelection((current) => {
      const next: StarMapFilterSelection = { ...current };
      const state = cycleFilterState(current[key]);
      if (state === "neutral") delete next[key];
      else next[key] = state;
      writeStoredFilterSelection(next);
      return next;
    });
  }, []);

  const localInstanceId = health?.instanceId ?? "local";
  useEffect(() => {
    if (!health?.instanceId || !chatCards.hydrated) return;
    chatCards.remapOwner("local", health.instanceId);
  }, [chatCards, health?.instanceId]);
  const peers = useMemo(() => {
    const visible = (health?.peers ?? []).filter(
      (peer) => !peer.revokedAt && peer.status !== "revoked",
    );
    // Hiding offline instances is about the operator's own fleet noise (an
    // unused dev profile), so it only ever drops peers - the local body
    // stays on the map regardless of its own connection state.
    return preferences.hideOfflineInstances
      ? visible.filter((peer) => peer.status === "connected")
      : visible;
  }, [health, preferences.hideOfflineInstances]);
  const eventSubscriptionsJson = JSON.stringify(
    buildStarMapEventSubscriptions(peers, chatCards.cards),
  );
  useEffect(() => {
    if (!props.desktopApi?.setFederationEventSubscriptions) return;
    const subscriptions = JSON.parse(eventSubscriptionsJson) as ReturnType<typeof buildStarMapEventSubscriptions>;
    void props.desktopApi.setFederationEventSubscriptions({
      consumer: "star_map",
      subscriptions,
    });
    return () => {
      void props.desktopApi?.setFederationEventSubscriptions?.({
        consumer: "star_map",
        subscriptions: [],
      });
    };
  }, [eventSubscriptionsJson, props.desktopApi]);
  /**
   * Instances the view option is suppressing. Their threads are never
   * fetched — `useStarMapThreads` only sees the filtered peer list — so
   * an empty map caused by this setting cannot be detected by counting
   * threads. The count of hidden bodies is what we can honestly report.
   */
  const hiddenInstanceCount = useMemo(() => {
    if (!preferences.hideOfflineInstances) return 0;
    return (health?.peers ?? []).filter(
      (peer) =>
        !peer.revokedAt
        && peer.status !== "revoked"
        && peer.status !== "connected",
    ).length;
  }, [health, preferences.hideOfflineInstances]);

  /**
   * A thread an Agent asked to fly to that the map has not loaded. Asked for
   * by identity from the feed that owns it, the way an open card keeps its
   * own thread loaded, until it lands or the flight gives up.
   */
  const [flightDemand, setFlightDemand] = useState<NavigationIdentity>();
  /** The same, for the threads an Agent's highlight is waiting on. */
  const [highlightDemand, setHighlightDemand] = useState<
    readonly NavigationIdentity[]
  >([]);
  /** Every thread an Agent command is waiting on, split by owning feed. */
  const agentDemand = useMemo(() => {
    const local: NavigationIdentity[] = [];
    const remote: NavigationIdentity[] = [];
    for (const identity of [
      ...(flightDemand ? [flightDemand] : []),
      ...highlightDemand,
    ]) {
      const owner = identity.ownerInstanceId;
      if (
        !owner
        || owner === health?.instanceId
        || owner === STAR_MAP_LOCAL_INSTANCE_PLACEHOLDER
      ) {
        local.push({ backend: identity.backend, threadId: identity.threadId });
      } else {
        remote.push(identity);
      }
    }
    return { local, remote };
  }, [flightDemand, health?.instanceId, highlightDemand]);
  const demandedIdentitiesByInstance = useMemo(() => {
    const result = new Map<string, NavigationIdentity[]>();
    for (const card of chatCards.cards) {
      if (card.ownerInstanceId === health?.instanceId) continue;
      const identities = result.get(card.ownerInstanceId) ?? [];
      identities.push({
        backend: card.thread.source,
        threadId: card.thread.id,
        ownerInstanceId: card.ownerInstanceId,
      });
      result.set(card.ownerInstanceId, identities);
    }
    for (const identity of agentDemand.remote) {
      const owner = identity.ownerInstanceId!;
      const identities = result.get(owner) ?? [];
      identities.push(identity);
      result.set(owner, identities);
    }
    return result;
  }, [agentDemand, chatCards.cards, health?.instanceId]);
  /**
   * The manager thread while its card is being opened. The local feed holds
   * one filtered page, so a manager that has aged out of it, or that the
   * operator's filters exclude, only arrives if it is asked for by identity -
   * the same way an open chat card keeps its own thread loaded.
   */
  const [managerDemand, setManagerDemand] = useState<NavigationIdentity>();
  const demandedLocalIdentities = useMemo(() => {
    const identities: NavigationIdentity[] = chatCards.cards
      .filter((card) => card.ownerInstanceId === localInstanceId)
      .map((card) => ({ backend: card.thread.source, threadId: card.thread.id }));
    if (managerDemand) identities.push(managerDemand);
    identities.push(...agentDemand.local);
    return identities;
  }, [
    agentDemand,
    chatCards.cards,
    localInstanceId,
    managerDemand,
  ]);
  const localRowsAreOwnerMatched = props.localThreads === undefined;
  const localFeed = useLocalStarMapThreads({
    desktopApi: props.desktopApi,
    enabled: localRowsAreOwnerMatched,
    active,
    filters: filterSelection,
    reactions: reactionFilter,
    demandedIdentities: demandedLocalIdentities,
  });
  const localThreads = props.localThreads ?? localFeed.threads;
  const loadMoreLocal = localFeed.loadMore;
  const remote = useStarMapThreads({
    desktopApi: props.desktopApi,
    peers,
    enabled: active,
    demandedIdentitiesByInstance,
    filters: filterSelection,
    reactions: reactionFilter,
    refreshNonce: remoteRefreshNonce,
  });
  const projectDescriptorsByInstance = useMemo(() => {
    const descriptors = new Map(remote.directoriesByInstance);
    if (localRowsAreOwnerMatched) descriptors.set(localInstanceId, localFeed.directories);
    return descriptors;
  }, [remote.directoriesByInstance, localFeed.directories, localInstanceId, localRowsAreOwnerMatched]);
  const projectPages = useStarMapProjectPages({
    desktopApi: props.desktopApi, enabled: orbitMode || projectsMode, active,
    localInstanceId, descriptors: projectDescriptorsByInstance, filters: filterSelection,
    reactions: reactionFilter,
  });
  useEffect(() => {
    const pageError = [...projectPages.state.resources.values()]
      .map((resource) => navigationPageErrorCopy(resource.state.error)).find(Boolean);
    const error = projectPages.state.admissionError ?? pageError;
    if (error) setCardError(error);
  }, [projectPages.state]);
  const projectThreadsByInstance = useMemo(() => {
    const result = new Map<string, NavigationThreadSummary[]>();
    for (const resource of projectPages.state.resources.values()) {
      const target = resource.state.request.federationTarget;
      const owner = target?.scope === "remote" ? target.instanceId : localInstanceId;
      const threads = result.get(owner) ?? [];
      threads.push(...(resource.state.page?.entries ?? []).map((entry) => entry.row));
      result.set(owner, threads);
    }
    return result;
  }, [projectPages.state, localInstanceId]);
  // Providers across the fleet, so an opted-in provider chip only shows
  // when it tells cards apart.
  const fleetProviders = useMemo(() => starMapThreadProviders({
    instanceCounts: [
      localRowsAreOwnerMatched ? localFeed.counts : undefined,
      ...remote.countsByInstance.values(),
    ],
    threads: [
      ...localThreads,
      ...[...remote.threadsByInstance.values()].flat(),
      ...[...projectThreadsByInstance.values()].flat(),
    ],
  }), [
    localRowsAreOwnerMatched,
    localFeed.counts,
    remote.countsByInstance,
    remote.threadsByInstance,
    projectThreadsByInstance,
    localThreads,
  ]);
  const threadProviders = useStableThreadProviders(fleetProviders);
  const draftIndicatorThreads = useMemo(() => [
    ...localThreads, ...[...remote.threadsByInstance.values()].flat(),
  ], [localThreads, remote.threadsByInstance]);
  const localDraftThreadKeys = useThreadDraftIndicators({ composerDraftStore: props.composerDraftStore, threads: draftIndicatorThreads });
  // Cards name a Codex model provider from its owner's catalog. Inside the
  // main window the app already provides those catalogs; the dedicated
  // Star Map window reads its own.
  const parentProviderCatalogs = useContext(ThreadProviderCatalogsContext);
  const ownProviderCatalogs = !parentProviderCatalogs && active;
  const starMapWindowBackends = useBackendSummaries(props.desktopApi, { enabled: ownProviderCatalogs });
  const starMapOwnerBackends = useSidebarOwnerBackends(props.desktopApi, draftIndicatorThreads, { enabled: ownProviderCatalogs });
  const starMapProviderCatalogs = useThreadProviderCatalogs(starMapWindowBackends.backends, starMapOwnerBackends, undefined);
  const draftThreadKeys = props.draftThreadKeys ?? localDraftThreadKeys;
  const remoteGeometryError = remote.geometryErrorsByInstance.entries().next().value;
  const remoteGeometryErrorText = remoteGeometryError
    ? `${peers.find((peer) => peer.id === remoteGeometryError[0])?.label ?? remoteGeometryError[0]}: ${remoteGeometryError[1]}`
    : undefined;
  const federationLayoutReady =
    (!localRowsAreOwnerMatched || (localFeed.geometryReady && Boolean(localFeed.counts)) || Boolean(localFeed.error))
    && (!props.desktopApi?.readFederationHealth
    || (
      health !== undefined
      && (
        !props.desktopApi.getNavigationQueryPage
        || peers.every(
          (peer) =>
            peer.status !== "connected"
            || !peer.capabilities.includes("thread_navigation")
            || peer.navigationQueryProtocol !== 2
            || ((remote.geometryReadyInstanceIds.has(peer.id) || remote.geometryErrorsByInstance.has(peer.id))
              && (remote.queriedInstanceIds.has(peer.id) || remote.unreachableInstanceIds.has(peer.id))),
        )
      )
    ));
  const refreshRemoteInstance = remote.refreshInstance;
  const loadMoreRemoteInstance = remote.loadMoreInstance;
  const [loadingThreadInstances, setLoadingThreadInstances] = useState<Set<string>>(new Set());
  const loadMoreThreadInstances = useRef(new Set<string>());
  const loadMoreOwnerThreads = useCallback((instanceId: string) => {
    if (loadMoreThreadInstances.current.has(instanceId)) return;
    loadMoreThreadInstances.current.add(instanceId);
    setLoadingThreadInstances(new Set(loadMoreThreadInstances.current));
    const read = instanceId === localInstanceId ? loadMoreLocal() : loadMoreRemoteInstance(instanceId);
    void read.catch((error: unknown) => setCardError(error instanceof Error ? error.message : String(error))).finally(() => {
      loadMoreThreadInstances.current.delete(instanceId);
      setLoadingThreadInstances(new Set(loadMoreThreadInstances.current));
    });
  }, [localInstanceId, loadMoreLocal, loadMoreRemoteInstance]);
  const onUserRepliedToThread = props.onUserRepliedToThread;
  const reportUserRepliedToThread = useCallback(
    async (thread: NavigationThreadSummary): Promise<void> => {
      await onUserRepliedToThread?.(thread);
      const target = thread.federation?.ref.target;
      if (target && isRemoteFederationTarget(target)) {
        // `markThreadsSeen` optimistically patches the local navigation
        // snapshot, but peer cards render from `useStarMapThreads`. Refresh
        // that owning feed only after its seen watermark reaches the peer.
        await refreshRemoteInstance(target.instanceId);
      }
    },
    [onUserRepliedToThread, refreshRemoteInstance],
  );
  const arrangement = useStarMapArrangement({ desktopApi: props.desktopApi });
  // Load-card membership lives in the synced arrangement, so a card opened
  // on one machine is on the map from every machine in the fleet.
  const loadCardInstanceIds = useMemo(
    () => arrangement.instancesWithCard(STAR_MAP_LOAD_CARD_KEY),
    [arrangement],
  );
  const loadCardInstances = useMemo(
    () => new Set(loadCardInstanceIds),
    [loadCardInstanceIds],
  );
  const instanceLoads = useStarMapInstanceLoad({
    desktopApi: props.desktopApi,
    instanceIds: loadCardInstanceIds,
    active,
  });
  const toggleLoadCard = useCallback(
    (instanceId: string) => {
      arrangement.setCardPosition(
        instanceId,
        STAR_MAP_LOAD_CARD_KEY,
        arrangement.isCardPlaced(instanceId, STAR_MAP_LOAD_CARD_KEY)
          ? null
          : { dx: 0, dy: 0 },
      );
    },
    [arrangement],
  );

  // The hub is the local instance unless this instance is a pure client -
  // then its enrolled gateway anchors the constellation and the local node
  // rides a lane with its siblings.
  const hubInstanceId = useMemo(() => {
    if (!health || health.role !== "client") return localInstanceId;
    const gatewayId =
      health.clientEnrollment?.gatewayInstanceId
      ?? peers.find((peer) => peer.role === "gateway")?.id;
    return gatewayId ?? localInstanceId;
  }, [health, localInstanceId, peers]);

  const laneLayout = useMemo(
    () =>
      computeStarMapLayout(
        [
          {
            instanceId: localInstanceId,
            isHub: hubInstanceId === localInstanceId,
          },
          ...peers.map((peer) => ({
            instanceId: peer.id,
            isHub: peer.id === hubInstanceId,
          })),
        ],
        viewportSize.width,
      ),
    [hubInstanceId, localInstanceId, peers, viewportSize.width],
  );

  const attentionByInstance = useMemo(() => {
    // One pass for both optimistic edits a card can be carrying: the
    // archive that hid it, and the rename its feed has not echoed yet.
    // Threads are rebuilt only while an edit is outstanding, so the
    // ordinary case keeps the identities the feed handed over.
    const withLocalEdits = (instanceId: string, threads: NavigationThreadSummary[]) => {
      const kept =
        archivedThreadKeys.size === 0
          ? threads
          : threads.filter(
              (thread) =>
                !archivedThreadKeys.has(starMapWorkspaceCardKey({
                  instanceId, threadKey: buildThreadIdentityKey(thread.source, thread.id),
                })),
            );
      if (renamedTitles.size === 0) return kept;
      return kept.map((thread) => {
        const edit = renamedTitles.get(
          buildThreadIdentityKey(thread.source, thread.id),
        );
        return edit === undefined || edit.applied === thread.title
          ? thread
          : { ...thread, title: edit.applied };
      });
    };
    const result = new Map<string, NavigationThreadSummary[]>();
    // The main-window snapshot also carries viewer-side pinned REMOTE
    // threads (Cmd+K unification). Those render under their owning
    // instance's cloud via the per-peer fetch - the local cloud takes
    // locally-owned threads only, or pinned remote cards would double up.
    result.set(
      localInstanceId,
      withLocalEdits(localInstanceId,
        selectFilteredThreads({
          ownerMatched: localRowsAreOwnerMatched,
          threads: [...new Map([...localThreads, ...(projectThreadsByInstance.get(localInstanceId) ?? [])]
            .map((thread) => [buildThreadIdentityKey(thread.source, thread.id), thread])).values()].filter(
            (thread) =>
              !thread.federation
              || !isRemoteFederationTarget(thread.federation.ref.target),
          ),
          selection: filterSelection,
          reactions: reactionFilter,
          sessionKeys: props.sessionKeys,
          summonedKeys,
        }),
      ),
    );
    for (const [instanceId, threads] of remote.threadsByInstance) {
      result.set(
        instanceId,
        withLocalEdits(instanceId,
          selectFilteredThreads({
            threads: [...new Map([...threads, ...(projectThreadsByInstance.get(instanceId) ?? [])]
              .map((thread) => [buildThreadIdentityKey(thread.source, thread.id), thread])).values()],
            ownerMatched: true,
            selection: filterSelection,
            reactions: reactionFilter,
            // Peers get the session keys too. Withholding them dropped
            // half of `isThreadActive` for every remote thread — a peer's
            // turn could only register through `threadStatus`, so the
            // renderer-observed thinking state counted for local work and
            // silently not for anyone else's.
            sessionKeys: props.sessionKeys,
            summonedKeys,
          }),
        ),
      );
    }
    // A summoned thread whose owning instance has not published it to this
    // window yet — a peer whose snapshot is a minute old, or one the
    // federated search reached but the map never fetched — is merged from
    // the search result itself. Front of the list, like every other summon,
    // so the caps cannot fold it away again.
    for (const summon of summonedThreads.values()) {
      const key = buildThreadIdentityKey(summon.source, summon.id);
      const instanceId = threadOwnerInstanceId(summon, localInstanceId);
      if (archivedThreadKeys.has(starMapWorkspaceCardKey({ instanceId, threadKey: key }))) continue;
      const present = result.get(instanceId) ?? [];
      if (
        present.some(
          (thread) =>
            buildThreadIdentityKey(thread.source, thread.id) === key,
        )
      ) {
        continue;
      }
      // Merged in after `withLocalEdits`, so the optimistic title has to
      // be applied here too — the same reason the archive check above is
      // repeated rather than inherited.
      const edit = renamedTitles.get(key);
      result.set(instanceId, [
        edit === undefined || edit.applied === summon.title
          ? summon
          : { ...summon, title: edit.applied },
        ...present,
      ]);
    }
    return result;
  }, [
    archivedThreadKeys,
    filterSelection,
    projectThreadsByInstance,
    localInstanceId,
    localThreads,
    localRowsAreOwnerMatched,
    props.sessionKeys,
    reactionFilter,
    remote,
    renamedTitles,
    summonedKeys,
    summonedThreads,
  ]);

  // Release optimistic hides once the thread has left its feed for real,
  // so a future thread reusing the key is not silently invisible.
  useEffect(() => {
    if (archivedThreadKeys.size === 0) return;
    const present = new Set<string>();
    for (const thread of localThreads) {
      present.add(starMapWorkspaceCardKey({
        instanceId: threadOwnerInstanceId(thread, localInstanceId), threadKey: buildThreadIdentityKey(thread.source, thread.id),
      }));
    }
    for (const [instanceId, threads] of remote.threadsByInstance) {
      for (const thread of threads) {
        present.add(starMapWorkspaceCardKey({ instanceId, threadKey: buildThreadIdentityKey(thread.source, thread.id) }));
      }
    }
    setArchivedThreadKeys((current) => {
      const kept = [...current].filter((key) => present.has(key));
      return kept.length === current.size ? current : new Set(kept);
    });
    // Keyed on `.size` rather than the set: the guard above returns the
    // same reference when nothing is released, so identity would be a
    // stable dep too — but size makes the "runs when the set grows or
    // shrinks" intent explicit and cannot loop through its own setState.
  }, [archivedThreadKeys.size, localInstanceId, localThreads, remote]);

  // Release an optimistic title once a source has moved off the title the
  // rename replaced — to this window's name, to someone else's, or to
  // nothing at all when the thread is gone, so a card that never comes
  // back cannot pin a title on whatever later reuses its key.
  useEffect(() => {
    if (renamedTitles.size === 0) return;
    // Summons FIRST, so a feed that carries the same thread overwrites
    // them. A summoned card can be the only source there is — a peer
    // thread the federated search reached and this window has never
    // fetched — and reading only the feeds would release its title
    // immediately, undoing the rename on the very next render.
    const titleByKey = new Map<string, string>();
    for (const [key, summon] of summonedThreads) {
      titleByKey.set(key, summon.title);
    }
    for (const thread of localThreads) {
      titleByKey.set(
        buildThreadIdentityKey(thread.source, thread.id),
        thread.title,
      );
    }
    for (const threads of remote.threadsByInstance.values()) {
      for (const thread of threads) {
        titleByKey.set(
          buildThreadIdentityKey(thread.source, thread.id),
          thread.title,
        );
      }
    }
    setRenamedTitles((current) => {
      const kept = [...current].filter(
        ([key, edit]) => titleByKey.get(key) === edit.previous,
      );
      return kept.length === current.size ? current : new Map(kept);
    });
    // On the map itself rather than its `.size`, unlike the archive
    // release above: a second rename of the same card changes an entry
    // without changing the count, and this effect reads the entries.
  }, [localThreads, remote, renamedTitles, summonedThreads]);

  /**
   * Orbit-lens project clouds: each instance's threads grouped by project,
   * capped per group, and seated around the body. Undefined outside orbit
   * so the other lenses pay nothing for it.
   */
  const clusterClouds = useMemo(() => {
    if (!orbitMode) return undefined;
    const clouds = new Map<
      string,
      ReturnType<typeof computeClusterCloud>
    >();
    for (const [instanceId, threads] of attentionByInstance) {
      const expandedKeys = expandedKeysForScope(expandedClusters, instanceId);
      const cloud = computeClusterCloud({
        clusters: buildInstanceClusters({ threads, expandedKeys, descriptors: projectDescriptorsByInstance.get(instanceId) }),
        cardWidth: ORBIT_CARD_WIDTH,
        heightForThread: (thread) =>
          cardHeights.get(buildThreadIdentityKey(thread.source, thread.id))
          ?? STAR_MAP_ESTIMATED_CARD_HEIGHT,
        memory: cloudMemory.current.get(instanceId),
      });
      // Carrying the layout forward is what keeps an archived thread from
      // moving everything else: seats, ring allocation and cloud centres
      // all persist across the snapshot that removed it. Re-running this
      // memo with the same input is idempotent — every thread and cloud
      // simply keeps what it was just given.
      cloudMemory.current.set(instanceId, cloud.memory);
      clouds.set(instanceId, cloud);
    }
    return clouds;
  }, [attentionByInstance, cardHeights, expandedClusters, orbitMode, projectDescriptorsByInstance]);

  /**
   * Expand or collapse one cloud, in whichever lens owns it.
   *
   * `scopeId` names the body the cloud hangs off — an instance id in the
   * Instances lens, a `project:`-prefixed key in Projects — and keys both
   * the cloud memory and the expanded set, so the two lenses cannot read
   * each other's state for a cloud key they happen to share (they always
   * do: a project's catch-all cloud is keyed by the project itself).
   */
  const toggleClusterExpandedIn = useCallback(
    (
      memory: MutableRefObject<Map<string, StarMapCloudMemory>>,
      scopeId: string,
      clusterKey: string,
    ) => {
      // Unfolding or folding a cloud is a request to re-fit THAT cloud's
      // rings, so it can grow outward and shrink back. Its centre and its
      // seats stay: the cards already on screen are not what changed.
      memory.current.set(
        scopeId,
        refitCluster(
          memory.current.get(scopeId) ?? emptyCloudMemory(),
          clusterKey,
        ),
      );
      setExpandedClusters((current) => {
        const next = new Set(current);
        const key = `${scopeId}::${clusterKey}`;
        if (!next.delete(key)) next.add(key);
        return next;
      });
    },
    [],
  );

  const toggleClusterExpanded = useCallback(
    (instanceId: string, clusterKey: string) => {
      if (!expandedClusters.has(`${instanceId}::${clusterKey}`)) {
        const read = instanceId === localInstanceId ? loadMoreLocal() : loadMoreRemoteInstance(instanceId);
        void read.catch((error: unknown) => setCardError(error instanceof Error ? error.message : String(error)));
      }
      toggleClusterExpandedIn(cloudMemory, instanceId, clusterKey);
    },
    [
      expandedClusters,
      loadMoreRemoteInstance,
      loadMoreLocal,
      localInstanceId,
      toggleClusterExpandedIn,
    ],
  );

  const toggleProjectClusterExpanded = useCallback(
    (projectKey: string, clusterKey: string) =>
      toggleClusterExpandedIn(
        projectCloudMemory,
        projectClusterScope(projectKey),
        clusterKey,
      ),
    [toggleClusterExpandedIn],
  );

  const [projectGeometryTime] = useState(Date.now);
  const projects = useMemo(
    () => groupThreadsByProject(attentionByInstance, { summonedKeys, now: projectGeometryTime,
      descriptorsByInstance: projectDescriptorsByInstance }),
    [attentionByInstance, summonedKeys, projectDescriptorsByInstance, projectGeometryTime],
  );

  /**
   * Which of a project's members still have cards to hand over, and which
   * need a rebaseline — keyed by the project's fleet-wide identity.
   *
   * A body pools the same repository from every instance that has it, so
   * "load more" is a fan-out: each member is paged on the instance that
   * owns it, addressed by THAT instance's own directory key. Keying these
   * by the project key alone worked only while the two were the same
   * string.
   *
   * Read off `StarMapProject.members`, which the pooling pass has already
   * resolved: re-deriving the fleet-wide identity here meant walking every
   * instance's directory rows a second time on every render, and two
   * copies of a rule that has to agree to work at all.
   */
  const projectMembersWhere = useCallback(
    (wanted: (resource: NavigationWindowResource) => boolean) => {
      const members = new Map<string, StarMapProjectMember[]>();
      for (const project of projects) {
        for (const member of project.members) {
          if (remote.unreachableInstanceIds.has(member.instanceId)) continue;
          const resource = projectPages.state.resources.get(
            starMapProjectResource(member.instanceId, member.directoryKey),
          );
          if (!resource || !wanted(resource)) continue;
          members.set(project.key, [...members.get(project.key) ?? [], member]);
        }
      }
      return members;
    },
    [projectPages.state, projects, remote.unreachableInstanceIds],
  );
  const projectPageMembers = useMemo(
    () => projectMembersWhere((resource) => Boolean(resource.state.page?.nextCursor)),
    [projectMembersWhere],
  );
  const projectRecoveryMembers = useMemo(
    () => projectMembersWhere((resource) => Boolean(resource.state.rebaselineRequired)),
    [projectMembersWhere],
  );

  /**
   * Card key for a thread in the Projects lens.
   *
   * Cards there are scoped by their OWNING instance, not by the project, so
   * anything addressing them by key — selection, the camera — has to agree
   * with the card's own `cardKey` exactly. Kept in one place because they
   * disagreeing is silent: the selection would simply never highlight.
   */
  const projectCardKey = useCallback(
    (thread: NavigationThreadSummary) => {
      const threadKey = buildThreadIdentityKey(thread.source, thread.id);
      const owner = projectThreadOwner(thread) ?? localInstanceId;
      return `${owner ?? "project"}::${threadKey}`;
    },
    [localInstanceId],
  );

  /**
   * Projects-lens clouds: the project's own cards around its body, and
   * each parent thread with replies as a sub-cloud beside it.
   *
   * Three pieces make that work where the first attempt did not. The
   * project pools into ONE bucket (`project`), so a repository checked
   * out at a different path on a second machine is one project rather
   * than one per machine. Its catch-all is the `core` cloud, seated ON
   * the body with the centre seat left free, so the body sits among its
   * own cards instead of 400px from the nearest one. And the sub-clouds
   * are seated against the project's own chrome
   * (`STAR_MAP_PROJECT_KEEPOUT`) rather than an instance's, so they
   * pack in tight against a label instead of clearing a sun.
   *
   * Undefined outside the lens so the others pay nothing for it.
   */
  const projectClouds = useMemo(() => {
    if (!projectsMode) return undefined;
    const clouds = new Map<string, ReturnType<typeof computeClusterCloud>>();
    for (const project of projects) {
      const scopeId = projectClusterScope(project.key);
      const cloud = computeClusterCloud({
        clusters: buildInstanceClusters({
          expandedKeys: expandedKeysForScope(expandedClusters, scopeId),
          maxCardsPerGroup: PROJECT_MAX_CARDS_PER_GROUP,
          project: {
            key: project.key,
            label: project.label,
            totalCount: project.totalThreadCount,
          },
          threads: project.threads,
        }),
        cardWidth: ORBIT_CARD_WIDTH,
        core: project.key,
        heightForThread: (thread) =>
          cardHeights.get(buildThreadIdentityKey(thread.source, thread.id))
          ?? STAR_MAP_ESTIMATED_CARD_HEIGHT,
        keepout: STAR_MAP_PROJECT_KEEPOUT,
        memory: projectCloudMemory.current.get(scopeId),
      });
      // See `clusterClouds`: carrying the layout forward is what keeps an
      // archived thread from moving everything else.
      projectCloudMemory.current.set(scopeId, cloud.memory);
      clouds.set(project.key, cloud);
    }
    return clouds;
  }, [cardHeights, expandedClusters, projects, projectsMode]);

  /**
   * Gated on the lens like `projectClouds`, and for a sharper reason than
   * saving work: without the clouds the card count falls back to a
   * project's FULL thread list, so the other lenses would pack the whole
   * galaxy over every thread in the fleet on every streamed delta and
   * throw the result away — every reader below is behind `projectsMode`.
   */
  const projectLayout = useMemo(() => {
    if (!projectClouds) return EMPTY_PROJECT_LAYOUT;
    return computeProjectLayout({
      cardWidth: ORBIT_CARD_WIDTH,
      projects: projects.map((project) => {
        const cloud = projectClouds.get(project.key);
        return {
          key: project.key,
          cardCount: cloud?.threads.length ?? 0,
          // Spacing tracks the seated clouds, exactly as instance
          // spacing does — see the `extents` argument to
          // `computeOrbitPlacement`.
          extent: cloud?.extent,
          mass: project.mass,
        };
      }),
    });
  }, [projectClouds, projects]);

  /**
   * Where each card sits in the Projects lens, by the card key its shell
   * carries.
   *
   * One pass over the clouds, read by everything that has to address a
   * project's card without knowing which project holds it: its rect, its
   * drag anchor, the camera, the marquee. Rebuilding that lookup per
   * reader is how the rect map and the render came to disagree about
   * which edge a slot hangs from.
   */
  const projectSeats = useMemo(() => {
    const seats = new Map<
      string,
      {
        instanceId: string;
        threadKey: string;
        placement: { x: number; y: number };
        /** Where the card sits with no offset of its own. */
        slot: StarMapCardSlot;
        /** What a hand-placed offset is measured from. */
        center: { x: number; y: number };
        /** One region per project, so any card can reach any seat. */
        detentRadius: number;
      }
    >();
    if (!projectClouds) return seats;
    const placementByKey = new Map(
      projectLayout.projects.map((placement) => [placement.key, placement]),
    );
    for (const project of projects) {
      const placement = placementByKey.get(project.key);
      const cloud = projectClouds.get(project.key);
      if (!placement || !cloud) continue;
      // Once per project, not once per card: the radius is a property of
      // the cloud, and computing it per card walked every slot N times.
      const detentRadius = cloudDetentRadius(cloud.slots);
      cloud.threads.forEach((thread, index) => {
        const slot = cloud.slots[index];
        if (!slot) return;
        seats.set(projectCardKey(thread), {
          instanceId: projectThreadOwner(thread) ?? localInstanceId ?? "project",
          threadKey: buildThreadIdentityKey(thread.source, thread.id),
          placement: { x: placement.x, y: placement.y },
          slot,
          center: cloud.clusters[cloud.clusterIndexByCard[index]].center,
          detentRadius,
        });
      });
    }
    return seats;
  }, [
    localInstanceId,
    projectCardKey,
    projectClouds,
    projectLayout,
    projects,
  ]);

  /**
   * Hand-placed offsets for the Projects lens, by card key.
   *
   * Its own rows (`starMapProjectArrangementKey`), because the Instances
   * lens measures the same card's slot from a different body: sharing one
   * row would fling a card by the distance between its machine and its
   * project every time the operator switched lens.
   */
  const projectOffsets = useMemo(() => {
    const offsets = new Map<string, StarMapCardOffset>();
    for (const [cardKey, seat] of projectSeats) {
      const offset = arrangement.offsetFor(
        seat.instanceId,
        starMapProjectArrangementKey(seat.threadKey),
      );
      if (offset) offsets.set(cardKey, offset);
    }
    return offsets;
  }, [arrangement, projectSeats]);

  /**
   * The anchor a hand-placed card's stored offset is measured from in a
   * radial lens: its cloud's centre. A placed card therefore rides with
   * its cloud when the cloud re-seats, and holds its spot in the cloud
   * when cloudmates come and go — the scatter slots reflow around it
   * without touching it. Undefined in lanes, which keep slot-relative
   * offsets, and for non-thread cards like the load card.
   *
   * Both radial lenses answer, from their own clouds: the rule is the
   * same, and only the cloud a card belongs to differs.
   */
  const clusterAnchorFor = useCallback(
    (instanceId: string, threadKey: string) => {
      if (projectsMode) {
        const seat = projectSeats.get(`${instanceId}::${threadKey}`);
        return seat ? { slot: seat.slot, center: seat.center } : undefined;
      }
      const cloud = clusterClouds?.get(instanceId);
      if (!cloud) return undefined;
      const index = cloud.threads.findIndex(
        (thread) =>
          buildThreadIdentityKey(thread.source, thread.id) === threadKey,
      );
      if (index < 0) return undefined;
      const cluster = cloud.clusters[cloud.clusterIndexByCard[index]];
      return { slot: cloud.slots[index], center: cluster.center };
    },
    [clusterClouds, projectSeats, projectsMode],
  );

  /**
   * Which arrangement row a card's offset belongs in, for the lens on
   * screen. See `STAR_MAP_PROJECT_ARRANGEMENT_PREFIX`: the two radial
   * lenses measure a slot from different bodies, so one offset cannot
   * serve both.
   *
   * For the readers that serve BOTH lenses — the card menu's reset, the
   * group-move commit. Code already inside a projects-only path calls
   * `starMapProjectArrangementKey` outright, because routing it through a
   * lens test there would suggest the lens could be something else.
   */
  const arrangementThreadKey = useCallback(
    (threadKey: string) =>
      projectsMode ? starMapProjectArrangementKey(threadKey) : threadKey,
    [projectsMode],
  );

  /**
   * A filtered-to-nothing map is otherwise indistinguishable from a
   * broken or still-loading one: the star field renders, and every card
   * is simply absent. The operator needs to be told it was their filter.
   */
  const matchedThreadCount = useMemo(
    () =>
      [...attentionByInstance.values()].reduce(
        (total, threads) => total + threads.length,
        0,
      ),
    [attentionByInstance],
  );
  const reactionFilterActive = isNavigationReactionFilterActive(reactionFilter);
  const hasFilterSelection = Object.keys(filterSelection).length > 0 || reactionFilterActive;

  const clearFilters = useCallback(() => {
    setFilterSelection({});
    setReactionFilter(undefined);
    writeStoredFilterSelection({});
  }, []);

  const showOfflineInstances = useCallback(() => {
    setPreferences((current) => {
      const next = { ...current, hideOfflineInstances: false };
      writeStoredPreferences(next);
      return next;
    });
  }, []);

  // Chip counts answer "how many cards is this chip about", measured
  // against whatever the other facets already allow.
  const localFacetCountsKnown = !localRowsAreOwnerMatched || (Boolean(localFeed.facets) && !localFeed.stale && !localFeed.error);
  const remoteFacetCountsKnown = (!props.desktopApi?.readFederationHealth || health !== undefined)
    && peers.every((peer) => peer.status === "connected" && peer.navigationQueryProtocol === 2
      && peer.capabilities.includes("thread_navigation") && remote.facetsByInstance.has(peer.id)
      && !remote.staleInstanceIds.has(peer.id) && !remote.unreachableInstanceIds.has(peer.id));
  const facetCountsKnown = localFacetCountsKnown && remoteFacetCountsKnown;
  const attentionCountsKnown = { local: localFacetCountsKnown, remote: remoteFacetCountsKnown, unread: facetCountsKnown };
  const filterCounts = useMemo(() => {
    let counts = localFeed.facets?.matches ?? countFilterMatches({
      selection: filterSelection,
      reactions: reactionFilter,
      sessionKeys: props.sessionKeys,
      threads: (localRowsAreOwnerMatched ? [] : localThreads).filter(
        (thread) =>
          !thread.federation
          || !isRemoteFederationTarget(thread.federation.ref.target),
      ),
    });
    for (const facets of remote.facetsByInstance.values()) {
      counts = addFilterMatchCounts(counts, facets.matches);
    }
    return counts;
  }, [filterSelection, reactionFilter, localThreads, localRowsAreOwnerMatched, localFeed.facets, props.sessionKeys, remote]);

  /**
   * The Attention chip's two indicators.
   *
   * Counted alongside `filterCounts` rather than derived from it: that
   * map holds one number per chip, and this chip draws two — plus the
   * local/remote split inside the first, which no single-key tally can
   * carry.
   */
  const attentionCounts = useMemo(() => {
    let counts = localFeed.facets ? { activeLocal: localFeed.facets.active, activeRemote: 0, unread: localFeed.facets.unread } : countAttentionSignals({
      selection: filterSelection,
      reactions: reactionFilter,
      sessionKeys: props.sessionKeys,
      threads: (localRowsAreOwnerMatched ? [] : localThreads).filter(
        (thread) =>
          !thread.federation
          || !isRemoteFederationTarget(thread.federation.ref.target),
      ),
    });
    for (const facets of remote.facetsByInstance.values()) {
      counts = addAttentionCounts(counts, { activeLocal: 0, activeRemote: facets.active, unread: facets.unread });
    }
    return counts;
  }, [filterSelection, reactionFilter, localThreads, localRowsAreOwnerMatched, localFeed.facets, props.sessionKeys, remote]);

  // Sum per-instance emoji counts over the map's Attention population, matching
  // `facetsByInstance`. Peers on older builds omit `attentionReactions`, so
  // fall back to counting their loaded Attention rows.
  const attentionReactionFacets = useMemo(() => {
    const localFacets = localFeed.facets?.attentionReactions ?? countAttentionReactionFacets({
      selection: filterSelection,
      sessionKeys: props.sessionKeys,
      threads: (localRowsAreOwnerMatched && localFeed.facets === undefined ? [] : localThreads).filter(
        (thread) =>
          !thread.federation
          || !isRemoteFederationTarget(thread.federation.ref.target),
      ),
    });
    const lists: Array<readonly NavigationReactionFacet[] | undefined> = [localFacets];
    for (const [instanceId, facets] of remote.facetsByInstance) {
      lists.push(
        facets.attentionReactions ?? countAttentionReactionFacets({
          selection: filterSelection,
          sessionKeys: props.sessionKeys,
          threads: remote.threadsByInstance.get(instanceId) ?? [],
        }),
      );
    }
    return mergeNavigationReactionFacets(lists);
  }, [filterSelection, localThreads, localRowsAreOwnerMatched, localFeed.facets, props.sessionKeys, remote]);

  const attentionReactions = useMemo(
    () => ({
      facets: attentionReactionFacets,
      filter: reactionFilter,
      onChange: handleReactionFilterChange,
    }),
    [attentionReactionFacets, handleReactionFilterChange, reactionFilter],
  );

  /**
   * Whether the Attention chip draws its remote-turn readout.
   *
   * Fronting a peer is the reason to draw it — a permanent 0 on a
   * single-machine setup is noise. The count is ORed in so the readout
   * can never hide a non-zero: `peers` is the capability and
   * `activeRemote` is the fact, and they part company for a frame when a
   * peer leaves the directory, since the retention pass that drops its
   * threads is an effect and runs after the render that shrank `peers`.
   * The cards are on their way out in that frame too, so this is belt
   * and braces rather than a bug being fixed — but it is free, and it
   * makes "the drawn numbers account for every card the filter matched"
   * true in every frame instead of almost every frame.
   */
  const showRemoteTurns = peers.length > 0 || attentionCounts.activeRemote > 0;

  // Which chips the band has room for. The chips carry live counts, so
  // the width they need is a property of the data rather than of the
  // window — see `resolveFilterFit` for the two constants that were wrong
  // before this measured. `full` until measured: the strip is what the
  // band is for.
  const bandRef = useRef<HTMLDivElement>(null);
  const filterStripRef = useRef<HTMLDivElement>(null);
  const [filterFit, setFilterFit] = useState<StarMapFilterFit>("full");

  // A zero chip can only filter the map down to nothing, so it is the
  // cheapest thing to lose — unless the operator is actually filtering on
  // it, in which case dropping it would strand a filter they cannot see
  // to undo.
  const droppableFilters = useMemo(() => {
    const droppable = new Set<number>();
    if (!facetCountsKnown) return droppable;
    STAR_MAP_FILTERS.forEach((definition, index) => {
      if (
        filterCounts[definition.key] === 0
        && filterSelection[definition.key] === undefined
        && !(definition.key === "attention" && reactionFilterActive)
      ) {
        droppable.add(index);
      }
    });
    return droppable;
  }, [filterCounts, filterSelection, facetCountsKnown, reactionFilterActive]);

  useLayoutEffect(() => {
    const band = bandRef.current;
    const strip = filterStripRef.current;
    if (!band || !strip) return;

    const measure = () => {
      // Everything in the band that is not the strip, plus the gaps: what
      // is left is what the strip may occupy. Read from the live boxes
      // rather than from the tokens, so a platform's stoplight
      // reservation or a longer wordmark is accounted for by being there.
      const bandStyle = getComputedStyle(band);
      const bandGap = parseFloat(bandStyle.columnGap) || 0;
      let taken = parseFloat(bandStyle.paddingLeft) + parseFloat(bandStyle.paddingRight);
      let siblings = 0;
      for (const child of band.children) {
        if (child === strip.parentElement || child === strip) continue;
        taken += child.getBoundingClientRect().width;
        siblings += 1;
      }
      // One gap per sibling, plus the one between the strip and them.
      taken += bandGap * siblings;

      const stripStyle = getComputedStyle(strip);
      const stripGap = parseFloat(stripStyle.columnGap) || 0;
      const chips: number[] = [];
      // Everything in the row that is not a chip - the "Clear" button -
      // costs its width plus its gap, and unlike a chip it never leaves
      // when the row is reduced. Left out, the row measures 56px narrower
      // than it is and the clip below silently slices the last chip.
      let reserved = 0;
      for (const child of strip.children) {
        const width = child.getBoundingClientRect().width;
        if (child.classList.contains("star-map__filter-chip")) chips.push(width);
        else reserved += width + stripGap;
      }
      setFilterFit(
        resolveFilterFit({
          available: band.getBoundingClientRect().width - taken,
          chipWidths: chips,
          droppable: droppableFilters,
          gap: stripGap,
          reserved,
        }),
      );
    };

    measure();
    // Same shape as the card observer above: jsdom has none, and the
    // initial measure still runs there.
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    // The band's width comes from the window, so watching it alone only
    // catches resizes. What the strip NEEDS can change without the window
    // moving at all: `--font-sans` leads with a web font, so the first
    // layout measures fallback metrics and every box changes when the real
    // face arrives, and macOS fullscreen drops the chrome's 80px stoplight
    // reservation in place. Watching the two boxes whose content decides
    // the fit catches both. No feedback loop: a fit change moves the
    // strip's own width, but the measurement reads the chips' natural
    // widths and the band's, neither of which the fit alters, so the
    // second pass resolves the same state and React bails on the set.
    observer.observe(band);
    observer.observe(strip);
    const chrome = band.firstElementChild;
    if (chrome && chrome !== strip.parentElement) observer.observe(chrome);
    return () => observer.disconnect();
    // Counts and selection change chip widths and what may be dropped, so
    // both have to re-measure.
  }, [droppableFilters, filterCounts, hasFilterSelection, reactionFilter]);

  const lanes = useMemo(() => {
    const result = new Map<
      string,
      { threads: NavigationThreadSummary[]; heights: number[]; count: number }
    >();
    for (const [instanceId, threads] of attentionByInstance) {
      // Orbit reads its cloud layout: the flat list is already grouped,
      // capped per cluster, and slot-aligned, so the lane triple simply
      // mirrors it. Per-cloud "+N more" chips carry the overflow.
      if (orbitMode) {
        const cloud = clusterClouds?.get(instanceId);
        result.set(instanceId, {
          threads: cloud?.threads ?? [],
          heights: cloud?.heights ?? [],
          count: cloud?.threads.length ?? 0,
        });
        continue;
      }
      const heights = threads.map(
        (thread) =>
          cardHeights.get(buildThreadIdentityKey(thread.source, thread.id))
          ?? STAR_MAP_ESTIMATED_CARD_HEIGHT,
      );
      // A lane is no longer bounded by the window: the column grows as long
      // as it needs and the operator pans and zooms into it. Truncating at
      // the fold hid curated threads that were never coming back into
      // view — the cap that remains is a DOM-size backstop, not a design
      // limit.
      const count = visibleCardCount({
        heights,
        availableHeight: Number.POSITIVE_INFINITY,
        max: LANE_MAX_CARDS_PER_INSTANCE,
      });
      result.set(instanceId, { threads, heights, count });
    }
    return result;
  }, [attentionByInstance, cardHeights, clusterClouds, orbitMode]);

  const topology = useMemo(
    () =>
      buildFederationTopology({
        localInstanceId,
        localRole: health?.role ?? "gateway",
        peers,
        gatewayInstanceId: health?.clientEnrollment?.gatewayInstanceId,
      }),
    [health, localInstanceId, peers],
  );

  const orbit = useMemo(
    () =>
      computeOrbitPlacement({
        nodes: topology,
        cardCounts: new Map(
          // Deliberately NOT counting the load card: extent is derived
          // from the cards, so including it would move every thread card
          // in the cloud the moment the load card opened.
          [...lanes].map(([instanceId, lane]) => [instanceId, lane.count]),
        ),
        cardWidth: ORBIT_CARD_WIDTH,
        // Cloud extents measured from the seated clusters, so instance
        // spacing tracks what is actually drawn rather than a ring formula.
        extents: clusterClouds
          ? new Map(
              [...clusterClouds].map(([instanceId, cloud]) => [
                instanceId,
                cloud.extent,
              ]),
            )
          : undefined,
      }),
    [clusterClouds, lanes, topology],
  );

  /** Bodies plus their card slots, in whichever space the layout uses. */
  const bodies = useMemo(() => {
    if (orbitMode) {
      return orbit.instances.map((instance) => {
        const cloud = clusterClouds?.get(instance.instanceId);
        return {
          instanceId: instance.instanceId,
          isHub: instance.isHub,
          x: instance.x,
          y: instance.y,
          // Cloud slots when the instance has a thread feed; the ring
          // fallback only ever renders zero cards (no cloud, no lane).
          slots: cloud?.slots ?? instance.cardSlots,
          clusters: cloud?.clusters,
          clusterIndexByCard: cloud?.clusterIndexByCard,
          cardWidth: ORBIT_CARD_WIDTH,
          // Above the body, at a radius that does not depend on how many
          // cards the clouds hold — so opening it disturbs nothing. Gated
          // on membership like the lanes branch: without the check the card
          // rendered forever in this lens, and dismissing it only flipped
          // the toggle that reads the same membership.
          loadSlot: loadCardInstances.has(instance.instanceId)
            ? {
                dx: 0,
                // In overview the body counter-scales, and a fixed offset
                // would leave the readout buried under it. Scaling the
                // offset by the same factor reproduces the zoom-1 layout
                // in SCREEN pixels: offset * chromeScale * view.scale is
                // the offset itself, so the pair reads exactly as it does
                // close up.
                dy: overview ? ORBIT_LOAD_CARD_DY * chromeScale : ORBIT_LOAD_CARD_DY,
              }
            : undefined,
          // Clouds grow their extent, so orbit's canvas is already sized by
          // `computeOrbitPlacement`; only lanes derive theirs from content.
          contentBottom: 0,
        };
      });
    }
    return laneLayout.positions.map((position) => {
      const lane = lanes.get(position.instanceId);
      const threadHeights = lane?.heights.slice(0, lane.count) ?? [];
      const hasLoad = loadCardInstances.has(position.instanceId);
      // Thread slots are computed as if the load card did not exist, so
      // opening it moves nothing — not the stack, and not the hand-placed
      // cards whose offsets are relative to a slot. The card lands at the
      // top of the cloud (painted above, see STAR_MAP_LOAD_CARD_Z) and the
      // operator drags it wherever they want it; that position is synced,
      // so it is a one-time move rather than a standing annoyance.
      // Appending below the column was the other collision-free option and
      // was worse: on a long column the card opened off-screen, which reads
      // as a button that does nothing.
      const slots = computeCardSlots(threadHeights);
      const lastSlot = slots[slots.length - 1];
      return {
        instanceId: position.instanceId,
        isHub: position.isHub,
        x: position.x,
        y: position.y,
        slots,
        // Lanes have no clouds; present for a uniform body shape so the
        // shared consumers (cardRects, renderCloud) can branch on them.
        clusters: undefined,
        clusterIndexByCard: undefined,
        cardWidth: laneLayout.cardWidth,
        loadSlot: hasLoad ? { dx: 0, dy: STAR_MAP_CLOUD_TOP } : undefined,
        contentBottom: lastSlot
          ? lastSlot.dy + (threadHeights[threadHeights.length - 1] ?? 0)
          : hasLoad
            ? STAR_MAP_CLOUD_TOP + STAR_MAP_LOAD_CARD_HEIGHT
            : 0,
      };
    });
  }, [
    chromeScale,
    clusterClouds,
    laneLayout,
    lanes,
    loadCardInstances,
    orbit,
    orbitMode,
    overview,
  ]);

  /**
   * Lanes canvas: as wide as the instance row and as tall as the longest
   * column, never smaller than the window so a short map still fills it.
   *
   * Lanes used to have no canvas at all — the lens rendered straight into
   * the viewport and truncated each column at the fold. Sizing it to content
   * is what lets the shared pan/zoom reach a column that runs past the
   * bottom of the screen.
   */
  const lanesCanvas = useMemo(() => {
    let right = viewportSize.width;
    let bottom = viewportSize.height;
    for (const body of bodies) {
      right = Math.max(right, body.x + body.cardWidth / 2 + LANE_CANVAS_PADDING);
      bottom = Math.max(
        bottom,
        body.y + body.contentBottom + LANE_CANVAS_PADDING,
      );
    }
    return { width: right, height: bottom };
  }, [bodies, viewportSize.height, viewportSize.width]);

  const panZoomCanvas = useMemo(
    () =>
      orbitMode
        ? { width: orbit.canvasWidth, height: orbit.canvasHeight }
        : projectsMode
          ? {
              width: projectLayout.canvasWidth,
              height: projectLayout.canvasHeight,
            }
          : lanesCanvas,
    [
      lanesCanvas,
      orbit.canvasHeight,
      orbit.canvasWidth,
      orbitMode,
      projectLayout.canvasHeight,
      projectLayout.canvasWidth,
      projectsMode,
    ],
  );

  /** Canvas extent for callbacks defined above it. */
  const canvasBoundsRef = useRef(panZoomCanvas);
  canvasBoundsRef.current = panZoomCanvas;

  /** Visible bodies that a saved camera view can anchor to and restore against. */
  const viewRestoreAnchors = useMemo<StarMapViewAnchorPoint[]>(
    () =>
      projectsMode
        ? projectLayout.projects.map((project) => ({
            anchor: { kind: "project", projectKey: project.key },
            x: project.x,
            y: project.y,
          }))
        : bodies.map((body) => ({
            anchor: { kind: "instance", instanceId: body.instanceId },
            x: body.x,
            y: body.y,
          })),
    [bodies, projectLayout.projects, projectsMode],
  );
  viewRestoreAnchorsRef.current = {
    layout: preferences.layout,
    anchors: viewRestoreAnchors,
  };

  /**
   * The body the map opens on, in canvas units: this machine's own
   * cluster, or the heaviest project in the lens that has no instances.
   *
   * Opening on a body rather than on the middle of the canvas is what
   * makes a load sit still. Every lens sizes its canvas to the bounding
   * box of what it laid out, so the middle of that box moves whenever the
   * box does — a peer's first snapshot landing, a card measuring taller
   * than its estimate, a cloud gaining a ring. The map used to re-centre
   * on each of those, which is why opening it looked like it was flying
   * itself somewhere: it was, several times, before the fleet had
   * finished arriving. The home cluster's canvas position moves by the
   * same amount as the box, so placing the view on it cancels out and the
   * canvas grows around a map that has not moved.
   */
  const anchorBody = useMemo(() => {
    if (projectsMode) {
      // Projects pool threads across the fleet, so there is no local body
      // to hold; the first seat — the heaviest project — is the body this
      // lens is about. `computeProjectLayout` sorts by mass itself and
      // seats that project at radius zero, so the anchor names the body
      // rather than the point, and holds if the packing ever stops
      // putting a body on the core.
      //
      // Deliberately the CURRENT first seat rather than one latched for
      // the life of the lens. The seat does not move — it is the core —
      // so a project overtaking another during a load swaps who sits
      // there without moving where "there" is, and the anchor holds. A
      // latch would instead ride one project's own rank, and a project
      // that loses the top seat is pushed outward past everything
      // heavier: the anchor would drag the whole map after it, which is
      // the drift this anchor exists to prevent.
      return projectLayout.projects[0];
    }
    return (
      bodies.find((body) => body.instanceId === localInstanceId)
      ?? bodies.find((body) => body.isHub)
      ?? bodies[0]
    );
  }, [bodies, localInstanceId, projectLayout.projects, projectsMode]);
  /**
   * The same point, rebuilt only when it actually moves.
   *
   * `anchorBody` comes off a layout that is recomputed for every streamed
   * update, so its identity churns even when the body has not moved a
   * pixel. Hoisting the two coordinates out and memoising on those is the
   * same rule `panZoomCanvas` follows two lines up, and for the same
   * reason: an effect keyed on the identity would re-place — and so
   * re-render the whole map — on every delta.
   */
  const anchorX = anchorBody?.x;
  const anchorY = anchorBody?.y;
  const viewAnchor = useMemo(
    () =>
      anchorX === undefined || anchorY === undefined
        ? undefined
        : { x: anchorX, y: anchorY },
    [anchorX, anchorY],
  );

  // Trackpad: two-finger drag pans, pinch (ctrl+wheel) zooms about the
  // pointer. Registered natively because the listener must not be passive.
  // Sits below panZoomCanvas because the clamp needs `canvasBoundsRef`.
  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    let wheelOwner: "canvas" | "embedded" | undefined;
    let wheelIdleTimer: number | undefined;
    /**
     * Read at use, not captured, for the reason the pointer pan reads the
     * same refs: a cloud arriving mid-gesture resizes the canvas, and
     * clamping against the size the map had when this listener was
     * registered would pull the view in against bounds that no longer
     * exist. It also keeps those sizes OUT of the deps below — a relayout
     * that re-registers this listener tears down the idle timer, which is
     * the only thing that writes a pan to state.
     */
    const bounds = () => ({
      canvas: canvasBoundsRef.current,
      viewport: viewportSizeRef.current,
    });
    /**
     * End the wheel sequence. A pan only paints, so this is where it
     * becomes React state and a stored view; a pinch has already committed
     * each frame and this persists where it landed.
     */
    const settleWheelGesture = () => {
      const completedOwner = wheelOwner;
      wheelOwner = undefined;
      wheelIdleTimer = undefined;
      if (completedOwner === "canvas" && operatorMovedViewRef.current) {
        commitViewAndPersist(viewRef.current);
      }
    };
    const onWheel = (event: WheelEvent) => {
      // Pinch (ctrl+wheel) is a map gesture wherever the pointer is; a
      // plain scroll over a chat card belongs to that card's transcript.
      // Decide once per wheel sequence: the canvas moves underneath a
      // stationary trackpad cursor, so event.target can become a transcript
      // halfway through a pan. Reclassifying there used to stop the map dead.
      if (event.ctrlKey) {
        wheelOwner = "canvas";
      } else if (!wheelOwner) {
        wheelOwner = shouldPanOnWheel(event.target)
          ? "canvas"
          : "embedded";
      }
      if (wheelIdleTimer !== undefined) window.clearTimeout(wheelIdleTimer);
      wheelIdleTimer = window.setTimeout(
        settleWheelGesture,
        WHEEL_GESTURE_IDLE_MS,
      );
      if (wheelOwner === "embedded") return;
      event.preventDefault();
      abortFlight();
      // Both branches read the LIVE view rather than a `setView` updater's
      // `current`. During a keyboard flight the committed state is frozen at
      // the last landing, so an updater would compute this pinch from a base
      // several hundred pixels stale and then have it overwritten on the next
      // animation frame. Reading and writing the same ref lets the two
      // gestures compose: fly with WASD and pinch to zoom at the same time.
      operatorMovedViewRef.current = true;
      const current = viewRef.current;
      if (event.ctrlKey) {
        const rect = element.getBoundingClientRect();
        const pointerX = event.clientX - rect.left;
        const pointerY = event.clientY - rect.top;
        const scale = Math.min(
          MAX_ZOOM,
          Math.max(MIN_ZOOM, current.scale * (1 - event.deltaY / 240)),
        );
        const ratio = scale / current.scale;
        commitView(
          clampStarMapView({
            view: {
              scale,
              // Keep the point under the cursor pinned while scaling.
              x: pointerX - (pointerX - current.x) * ratio,
              y: pointerY - (pointerY - current.y) * ratio,
            },
            ...bounds(),
          }),
        );
        return;
      }
      // Translation changes no card geometry. Like pointer dragging, paint
      // live frames and commit React state once the gesture goes idle. Pinch
      // still commits above because zoom changes the cards' overview chrome.
      paintView(
        clampStarMapView({
          view: {
            ...current,
            x: current.x - event.deltaX,
            y: current.y - event.deltaY,
          },
          ...bounds(),
        }),
      );
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      element.removeEventListener("wheel", onWheel);
      // Run the pending settle rather than only cancelling it. A pan that
      // has not settled exists ONLY as a painted transform and `viewRef`,
      // so dropping the timer here would leave React state and the stored
      // view at the pre-pan position. The `commitViewAndPersist` closed
      // over here is the previous render's, so the view lands under the
      // layout the gesture was made in.
      if (wheelIdleTimer !== undefined) {
        window.clearTimeout(wheelIdleTimer);
        settleWheelGesture();
      }
    };
  }, [abortFlight, commitView, commitViewAndPersist, paintView]);

  const heldAnchor = orbitMode || projectsMode ? viewAnchor : undefined;
  const viewAnchorRef = useRef<
    { layout: string; x: number; y: number } | undefined
  >(undefined);

  // A lens switch is a different map, so the view starts placed again.
  // A layout effect, and declared above the placement below, because that
  // is now one too: a passive release would land after the placement had
  // already read the flag and bailed, leaving the new lens holding the old
  // lens's pan.
  useLayoutEffect(() => {
    operatorMovedViewRef.current = false;
  }, [preferences.layout]);

  const restoredViewLayoutRef = useRef<
    StarMapViewPreferences["layout"] | undefined
  >(undefined);
  useLayoutEffect(() => {
    if (!chatCards.hydrated) return;
    if (restoredViewLayoutRef.current === preferences.layout) return;
    const saved = chatCards.viewFor(preferences.layout);
    if (!saved) {
      restoredViewLayoutRef.current = preferences.layout;
      return;
    }
    if (!federationLayoutReady) return;
    restoredViewLayoutRef.current = preferences.layout;
    // The operator may use the map while a peer's first snapshot is still
    // loading. Their movement outranks a delayed startup restoration.
    if (operatorMovedViewRef.current) return;
    const contentBoxes: StarMapContentBox[] = viewRestoreAnchors.map(
      ({ x, y }) => ({
        left: x - STAR_MAP_EDGE_BODY_HALF_EXTENT,
        top: y - STAR_MAP_EDGE_BODY_HALF_EXTENT,
        right: x + STAR_MAP_EDGE_BODY_HALF_EXTENT,
        bottom: y + STAR_MAP_EDGE_BODY_HALF_EXTENT,
      }),
    );
    if (orbitMode) {
      for (const body of bodies) {
        for (const cluster of body.clusters ?? []) {
          contentBoxes.push({
            left: body.x + cluster.center.x - cluster.extent.rx,
            top: body.y + cluster.center.y - cluster.extent.ry,
            right: body.x + cluster.center.x + cluster.extent.rx,
            bottom: body.y + cluster.center.y + cluster.extent.ry,
          });
        }
      }
    } else if (projectsMode) {
      for (const project of projectLayout.projects) {
        for (const cluster of projectClouds?.get(project.key)?.clusters ?? []) {
          contentBoxes.push({
            left: project.x + cluster.center.x - cluster.extent.rx,
            top: project.y + cluster.center.y - cluster.extent.ry,
            right: project.x + cluster.center.x + cluster.extent.rx,
            bottom: project.y + cluster.center.y + cluster.extent.ry,
          });
        }
      }
    }
    for (const rect of flightRectsRef.current.values()) {
      contentBoxes.push({
        left: rect.x,
        top: rect.y,
        right: rect.x + rect.width,
        bottom: rect.y + rect.height,
      });
    }
    for (const card of chatCards.cards) {
      // Resolve every chat card against the CURRENT lens's anchors instead of
      // reading `card.rect`: on cold start `resolveRestoredAnchors` has not
      // cleared `pendingAnchorRestore` yet, and on a layout switch
      // `beginAnchorRebase` has not re-seated cards away from the old lens yet.
      const resolvedRect = resolveChatCardAnchorRect(
        card,
        resolveWorkspaceAnchorRef.current?.(card.anchor),
      );
      if (!resolvedRect) continue;
      contentBoxes.push({
        left: resolvedRect.left,
        top: resolvedRect.top,
        right: resolvedRect.left + resolvedRect.width,
        bottom: resolvedRect.top + resolvedRect.height,
      });
    }
    const restored = resolveRestoredStarMapView({
      saved,
      anchors: viewRestoreAnchors,
      contentBoxes,
      canvas: { width: panZoomCanvas.width, height: panZoomCanvas.height },
      viewport: { width: viewportSize.width, height: viewportSize.height },
      localInstanceId,
      localPlaceholderId: STAR_MAP_LOCAL_INSTANCE_PLACEHOLDER,
    });
    if (!restored) return;
    // Sync the anchor ref before the anchor-hold effect runs in this same
    // commit: `restored` is already placed against the current `heldAnchor`,
    // so letting anchor-hold subtract `heldAnchor - previous` would shift the
    // camera off the body on the exact frame federation layout settles.
    viewAnchorRef.current = heldAnchor
      ? { layout: preferences.layout, ...heldAnchor }
      : undefined;
    operatorMovedViewRef.current = true;
    commitView(restored);
  }, [
    bodies,
    chatCards,
    commitView,
    federationLayoutReady,
    heldAnchor,
    localInstanceId,
    orbitMode,
    panZoomCanvas.height,
    panZoomCanvas.width,
    preferences.layout,
    projectClouds,
    projectLayout.projects,
    projectsMode,
    viewRestoreAnchors,
    viewportSize.height,
    viewportSize.width,
  ]);

  /**
   * Hold the map on its home cluster so the operator does not open onto
   * empty space — but only while the view is still ours to place.
   *
   * The canvas size is an input here, and it changes whenever a cloud's
   * card count changes: archiving a card can drop a ring and resize the
   * whole canvas. Before the ownership check, that meant tidying up a
   * thread in one corner of the map threw away the operator's pan and
   * zoom and snapped them back to centre — the map moving under the
   * person using it.
   *
   * Ownership answers that for a map the operator has already moved, and
   * answers nothing for the first seconds of one they have not: a load is
   * a run of canvas resizes with the view still ours, so this effect
   * re-ran on each of them and the map visibly toured itself. Anchoring
   * is the other half — see `viewAnchor`. This still re-runs on every
   * resize, and that is the point: each run re-places the same body under
   * the same pixel, so the recompute is what keeps the map still rather
   * than what moves it.
   *
   * A layout effect, not a passive one: the anchor's new canvas position
   * is in the DOM as soon as React commits it, so a placement that waited
   * for paint would show one frame of the body in its new place under the
   * old transform — the content jumping, then the view catching up, once
   * per snapshot. Re-placing before paint makes the two writes land in the
   * same frame, which is what "the canvas grew, the map did not move"
   * actually looks like.
   */
  useLayoutEffect(() => {
    if (operatorMovedViewRef.current) return;
    const placed = placeStarMapView({
      anchor: viewAnchor,
      canvas: { width: panZoomCanvas.width, height: panZoomCanvas.height },
      viewport: { width: viewportSize.width, height: viewportSize.height },
      topAnchored: topAnchoredView,
    });
    // Most resizes during a load do not move the anchor: a cloud growing
    // downward changes the canvas height without changing the bounding
    // box's top-left, so the placement lands exactly where the view
    // already is. Committing it anyway would hand React a new object and
    // re-render every card on the map — synchronously, ahead of paint,
    // once per card measurement. Nothing is skipped by leaving early: the
    // live ref and the DOM only ever disagree during a gesture, and a
    // gesture owns the view, which the line above already returned on.
    const current = viewRef.current;
    if (
      placed.x === current.x
      && placed.y === current.y
      && placed.scale === current.scale
    ) {
      return;
    }
    commitView(placed);
  }, [
    commitView,
    topAnchoredView,
    panZoomCanvas.width,
    panZoomCanvas.height,
    viewAnchor,
    viewportSize.width,
    viewportSize.height,
  ]);

  /**
   * Hold the operator's view against the map rather than against the
   * canvas.
   *
   * Orbit and projects normalise their canvas so the leftmost, topmost
   * thing drawn clears the padding. That makes the anchor — and every body
   * measured alongside it — move whenever a cloud's extent changes on
   * those edges, while the view transform stays exactly where it was.
   * Expanding a cloud with its "+N more" chip slid the whole map several
   * hundred pixels sideways, and collapsing it slid the map back: the
   * operator asked one cloud for more cards and the map jumped out from
   * under them.
   *
   * So when the anchor moves, the view moves with it by the same amount in
   * viewport pixels, and the world point under any given pixel is the one
   * that was there before. The same `viewAnchor` the placement above holds
   * an unplaced map on, deliberately: the two paths differ in who owns the
   * view, not in which body the map is held by. Only while the view is the
   * operator's — before that the placement owns it. Layout effect, like
   * that placement, so the step lands in the same paint as the layout that
   * needed it.
   *
   * Cancelling that shift is the only thing this may do: it never places,
   * centres, or zooms. It does bound, and that is worth being explicit
   * about, because `clampStarMapView` says in as many words that it is
   * not to be re-run on a content change.
   *
   * The distinction is that a clamp of an ALREADY-COMPENSATED view is a
   * rescue rather than a placement — the shape `centerStarMapView`
   * describes and declines to build. `clampStarMapView` is a no-op on
   * every view inside its bounds, and the step lands inside them for any
   * view the operator can still use: it preserves each body's screen
   * position, so a map they were looking at is a map they are still
   * looking at. It can only bite when the canvas SHRANK under a view
   * parked hard against the edge that lost the content — folding an
   * expanded cloud back up while pinned to the far corner — and there the
   * choice is a bounded slide or a window of empty sky recoverable only
   * by "Reset view". The slide wins, and it is the reason the canvas size
   * is still an input here.
   *
   * Lanes is exempt: its canvas grows down and to the right from a fixed
   * corner, so nothing it lays out moves what is already drawn.
   */
  useLayoutEffect(() => {
    const previous = viewAnchorRef.current;
    viewAnchorRef.current = heldAnchor
      ? { layout: preferences.layout, ...heldAnchor }
      : undefined;
    if (!heldAnchor || !previous) return;
    // A lens switch is a different map on a different canvas, not this
    // one moving; the ownership reset and the placement above place it.
    if (previous.layout !== preferences.layout) return;
    if (!operatorMovedViewRef.current) return;
    const dx = heldAnchor.x - previous.x;
    const dy = heldAnchor.y - previous.y;
    if (dx === 0 && dy === 0) return;
    const current = viewRef.current;
    const step = { x: dx * current.scale, y: dy * current.scale };
    // Both gestures that integrate off a captured base repaint from it on
    // the very next frame, so each has to be stepped along with the view
    // or that frame computes over the top of this and puts the jump back.
    // The keyboard camera needs nothing: it re-reads the live view every
    // frame, so it is already composing with whatever landed since the
    // last one.
    //
    // Each is handed the CANVAS delta and converts it at the scale IT
    // paints with, which is not always the live view's. `dx * scale` is
    // only the right number of pixels for a writer painting at that
    // scale, and both of these can be painting at another one.
    //
    // The drag's base is stepped in place, because the drag holds this
    // object — at `panBase.scale`, the scale it captured at pointerdown
    // and keeps painting with, rather than a scale a pinch has since
    // committed underneath it.
    const panBase = panBaseRef.current;
    if (panBase) {
      panBase.x -= dx * panBase.scale;
      panBase.y -= dy * panBase.scale;
    }
    // A ⌘K flight carries both ends of its leg, and its destination is a
    // card that moved with everything else. It converts per end, because a
    // flight that starts zoomed out lands at 1:1 and the two ends owe
    // different pixel counts for the same shift. Corrected by the whole
    // delta even when the clamp below rescues the view by less: the card
    // moved that far, so that is where the flight has to land.
    flight.stepByCanvasDelta({ x: dx, y: dy });
    commitView(
      clampStarMapView({
        view: { ...current, x: current.x - step.x, y: current.y - step.y },
        canvas: { width: panZoomCanvas.width, height: panZoomCanvas.height },
        viewport: { width: viewportSize.width, height: viewportSize.height },
      }),
    );
  }, [
    commitView,
    flight,
    heldAnchor,
    panZoomCanvas.height,
    panZoomCanvas.width,
    preferences.layout,
    viewportSize.height,
    viewportSize.width,
  ]);

  /**
   * "Reset view": put the map back where it opens and hand ownership of the
   * view back to the app.
   *
   * Needed because the ownership rule is sticky for the life of the mounted
   * map — once the operator has moved the view, nothing else may place it.
   * That is right while they are working, but it leaves no way back from a
   * view that has drifted off the interesting part of the map, and the
   * clamp deliberately does not re-run when a cloud resizes. Clearing the
   * ref as well as re-centring means auto-centring resumes afterwards.
   */
  const resetView = useCallback(() => {
    // `0` mid-flight has to end the flight, not race it: a landing commits
    // the flight's destination and would silently undo the reset.
    abortFlight();
    operatorMovedViewRef.current = false;
    // commitView, not setView: `0` can be pressed mid-flight, and the
    // keyboard camera's next frame reads the live ref. Committing to state
    // alone would be silently overwritten by that frame — and, because
    // React's last-rendered transform still matched, would not even repaint.
    const reset = placeStarMapView({
      anchor: viewAnchor,
      canvas: { width: panZoomCanvas.width, height: panZoomCanvas.height },
      viewport: { width: viewportSize.width, height: viewportSize.height },
      topAnchored: topAnchoredView,
    });
    commitView(reset);
    chatCards.resetView(preferences.layout);
  }, [
    abortFlight,
    chatCards,
    commitView,
    preferences.layout,
    topAnchoredView,
    panZoomCanvas.width,
    panZoomCanvas.height,
    viewAnchor,
    viewportSize.width,
    viewportSize.height,
  ]);

  const claimView = useCallback(() => {
    abortFlight();
    operatorMovedViewRef.current = true;
  }, [abortFlight]);


  /**
   * WASD / arrows fly the camera, `-` and `=` work the zoom, `0` resets.
   *
   * A map you fly over should move the way every other map you fly over
   * moves, and the pointer gestures alone leave the operator's other hand
   * with nothing to do.
   */
  const heldCameraKeys = useStarMapCameraKeys({
    layerRef,
    liveViewRef: viewRef,
    canvas: panZoomCanvas,
    viewport: viewportSize,
    onPaint: paintView,
    onCommit: commitViewAndPersist,
    onMoveStart: claimView,
    onResetView: resetView,
  });

  const peerById = useMemo(
    () => new Map(peers.map((peer) => [peer.id, peer])),
    [peers],
  );

  // Full display labels for every body on the map, including the local instance.
  const displayLabelById = useMemo(() => {
    const localSummary = {
      id: localInstanceId,
      label: health?.localLabel?.trim()
        || props.localInstanceLabel?.trim()
        || "This instance",
      profileName: health?.localProfileName,
    };
    return new Map(
      [localSummary, ...peers].map((entry) => [
        entry.id,
        formatFederationPeerDisplayLabel(entry),
      ]),
    );
  }, [health, localInstanceId, peers, props.localInstanceLabel]);

  // The instance card stacks machine and profile on separate lines to stay
  // narrow, so it needs the parts rather than the joined string, and it
  // draws the federation's short name for the machine when there is one.
  const displayLabelPartsById = useMemo(() => {
    const localSummary = {
      id: localInstanceId,
      label: health?.localLabel?.trim()
        || props.localInstanceLabel?.trim()
        || "This instance",
      profileName: health?.localProfileName,
      shortLabel: health?.localShortLabel,
    };
    return new Map(
      [localSummary, ...peers].map((entry) => [
        entry.id,
        formatFederationPeerDisplayLabelParts(entry),
      ]),
    );
  }, [health, localInstanceId, peers, props.localInstanceLabel]);

  /**
   * Instance id → label of another instance on the same physical machine.
   * Two profiles of one box report identical load, and two cards showing
   * the same numbers reads as a bug unless the card says why.
   *
   * Peer-to-peer only: `machineId` arrives on the peer host block, and the
   * local instance does not advertise a host block to itself, so a
   * local/peer pair sharing one machine is not detected yet.
   */
  const sharedMachineLabels = useMemo(() => {
    const byMachine = new Map<string, string[]>();
    for (const peer of peers) {
      const machineId = peer.host?.machineId;
      if (!machineId || peer.revokedAt) continue;
      byMachine.set(machineId, [...(byMachine.get(machineId) ?? []), peer.id]);
    }
    const labels = new Map<string, string>();
    for (const ids of byMachine.values()) {
      if (ids.length < 2) continue;
      for (const id of ids) {
        const others = ids
          .filter((candidate) => candidate !== id)
          .map((candidate) => {
            const parts = displayLabelPartsById.get(candidate);
            return parts?.profileName ?? parts?.shortLabel ?? parts?.label ?? candidate;
          });
        labels.set(id, others.join(", "));
      }
    }
    return labels;
  }, [displayLabelPartsById, peers]);

  /** Threads with a chat card open, so their card can say so. */
  const chattingThreadKeys = useMemo(
    () => new Set(chatCards.cards.map((card) => card.key)),
    [chatCards.cards],
  );
  /**
   * Live summaries for the open chat cards. `useStarMapChatCards` stores
   * the summary captured at open time and never reconciles it, which was
   * fine while cards only displayed the transcript — but the composer's
   * settings chip and menu read (and write) model / effort / access from
   * the summary, so a frozen copy would never reflect the very change the
   * menu just made. Card keys are thread identity keys, so the lookup is
   * direct. Undefined while no card is open so the map costs nothing then.
   */
  const liveChatCardThreads = useMemo(() => {
    if (chatCards.cards.length === 0) return undefined;
    const byKey = new Map<string, NavigationThreadSummary>();
    for (const thread of localThreads) {
      const threadKey = buildThreadIdentityKey(thread.source, thread.id);
      byKey.set(
        starMapWorkspaceCardKey({ instanceId: localInstanceId, threadKey }),
        thread,
      );
    }
    for (const [instanceId, threads] of remote.threadsByInstance) {
      for (const thread of threads) {
        const threadKey = buildThreadIdentityKey(thread.source, thread.id);
        byKey.set(starMapWorkspaceCardKey({ instanceId, threadKey }), thread);
      }
    }
    return byKey;
  }, [
    chatCards.cards.length,
    localInstanceId,
    localThreads,
    remote.threadsByInstance,
  ]);
  const { desktopApi, onFocusLocalInstance, onOpenLocalThread } = props;
  const openInstance = useCallback(
    (instanceId: string) => {
      if (instanceId === localInstanceId) {
        onFocusLocalInstance();
        return;
      }
      void desktopApi?.openFederationWindow?.({
        target: { scope: "remote", instanceId },
      });
    },
    [desktopApi, localInstanceId, onFocusLocalInstance],
  );

  // Thread cards float a chat card over the map rather than navigating
  // away from it: the whole point of the surface is to work across
  // instances without leaving. Cards carry their own session, so a remote
  // thread needs no pin and no snapshot merge.
  const openThread = useCallback(
    (thread: NavigationThreadSummary) => {
      // Open beside the thread's own card, in map coordinates. `cardRects`
      // is read through a ref because it is declared further down; the
      // callback only ever runs after a render has computed it.
      const threadKey = buildThreadIdentityKey(thread.source, thread.id);
      const target = thread.federation?.ref.target;
      const remoteOwner = target && isRemoteFederationTarget(target);
      const ownerInstanceId = projectThreadOwner(thread)
        ?? (remoteOwner ? target.instanceId : localInstanceId);
      const sourceKey = starMapWorkspaceCardKey({
        instanceId: ownerInstanceId,
        threadKey,
      });
      let anchor: SnapRect | undefined;
      for (const [key, rect] of flightRectsRef.current) {
        if (key === sourceKey) {
          anchor = rect;
          break;
        }
      }
      const ownerBody = bodies.find(
        (body) => body.instanceId === ownerInstanceId,
      );
      const placement = anchor
        ? {
            anchor: {
              anchor: {
                kind: "thread" as const,
                instanceId: ownerInstanceId,
                threadKey,
              },
              point: { x: anchor.x, y: anchor.y },
              instancePoint: ownerBody
                ? { x: ownerBody.x, y: ownerBody.y }
                : undefined,
            },
            sourceRect: {
              height: anchor.height,
              width: anchor.width,
              x: anchor.x,
              y: anchor.y,
            },
            bounds: canvasBoundsRef.current,
          }
        : undefined;
      return chatCards.open(
        ownerInstanceId,
        thread,
        placement,
        {
          persist: Boolean(remoteOwner || health?.instanceId),
          // A thread with no card in this lens (the Star Map manager, a
          // filtered-out thread) has nothing to open beside, so it opens
          // where the operator is looking.
          inView: {
            view: viewRef.current,
            viewport: viewportSizeRef.current,
            bounds: canvasBoundsRef.current,
          },
        },
      );
    },
    [bodies, chatCards, health?.instanceId, localInstanceId],
  );

  /**
   * The Manager button's open. An already-open card only rises in place,
   * and a new one opens beside the manager's own thread card when the lens
   * draws it, so either can sit off-screen (an open card may also be
   * restored from a previous session) and make the button look dead. Fly
   * to wherever the card ended up.
   */
  const openManagerThread = useCallback(
    (thread: NavigationThreadSummary) => {
      const rect = openThread(thread);
      if (chatCardIsInView(rect, viewRef.current, viewportSizeRef.current)) {
        return;
      }
      // As `flyForAgent` does: a ⌘K pick still waiting for its card would
      // otherwise land later and fly the map away again.
      setPendingFlight(undefined);
      operatorMovedViewRef.current = true;
      flight.flyTo(
        starMapViewFocusedOn({
          rect: {
            x: rect.left,
            y: rect.top,
            width: rect.width,
            height: rect.height,
          },
          canvas: canvasBoundsRef.current,
          viewport: viewportSizeRef.current,
          scale: viewRef.current.scale,
          topAnchored: topAnchoredView,
        }),
      );
    },
    [flight, openThread, topAnchoredView],
  );

  /**
   * Escape hatch off the card and into the full thread surface, for when
   * triage turns into real work. Local threads land in this window; remote
   * ones open their owning instance's viewer, which is what the card click
   * itself used to do.
   */
  const openThreadFully = useCallback(
    (thread: NavigationThreadSummary) => {
      if (
        thread.federation
        && isRemoteFederationTarget(thread.federation.ref.target)
      ) {
        void desktopApi?.openFederationWindow?.({
          target: thread.federation.ref.target,
          initialThread: thread.federation.ref,
        });
        return;
      }
      onOpenLocalThread(thread);
    },
    [desktopApi, onOpenLocalThread],
  );

  const [undoNotices, dispatchUndoNotice] = useReducer(appNoticeReducer, INITIAL_APP_NOTICE_STATE);
  const showUndoNotice = useCallback((notice: AppNoticeToastNotice) => dispatchUndoNotice({ type: "show", notice }), []);
  const dismissUndoNotice = useCallback((id: string) => dispatchUndoNotice({ type: "dismiss", id }), []);
  const pushThreadUndo = useThreadActionUndo(desktopApi, showUndoNotice, dismissUndoNotice);
  // The cards' PR chips draw the sidebar's eye and card: this window lists
  // the watches and merge build waits that wake its threads, stops and arms
  // them, and merges a thread's attached PR, reporting failures in its own
  // notice stack. It has no composer, so it cannot ask an agent to watch CI,
  // and no Continue After dialog to open.
  const threadPrWatchIndicators = useThreadPrWatchIndicators(desktopApi);
  const prWatchActions = useThreadPrWatchActions(desktopApi, showUndoNotice);
  const prAutoFixAvailable = props.prAutoFixAvailable;
  const threadPrWatchContext = useMemo(
    () => ({
      byThreadKey: threadPrWatchIndicators,
      ...(prAutoFixAvailable !== undefined ? { autoFixAvailable: prAutoFixAvailable } : {}),
      ...prWatchActions,
    }),
    [threadPrWatchIndicators, prAutoFixAvailable, prWatchActions],
  );
  const threadDependencyContext = useThreadDependencyIndicatorsValue(
    useThreadDependencyIndicators(desktopApi), undefined,
  );
  const [cardError, setCardError] = useState<string | undefined>(undefined);

  /**
   * The manager: one long-lived thread that can read this map through the
   * star-map Agent tools and act on it with the tool catalog every thread
   * already carries. Opened as an ordinary chat card, because that is what
   * it is.
   */
  const manager = useStarMapManager({
    desktopApi: props.desktopApi,
    // The resolved list, not the prop: a window that leaves `localThreads`
    // unset feeds itself, and the manager that read the empty prop would
    // never find the thread it just created.
    threads: localThreads,
    openThread: openManagerThread,
    onDemandThread: setManagerDemand,
    onRefreshLocalThreads: props.onRefreshLocalThreads,
    // Reported through the map's one error banner rather than a second one:
    // `.star-map__card-error` is absolutely positioned at a fixed spot, so
    // two of them occupy the same box and the later sibling hides the other.
    onError: setCardError,
  });

  /** Cards the operator has gathered, by card key. */
  const [selection, setSelection] = useState<ReadonlySet<string>>(new Set());

  /**
   * Where the map's own readouts sit, so an edge arrow can slide clear of
   * them instead of being drawn underneath one.
   *
   * The key hint and the selection bar paint ABOVE the arrows and are
   * near-opaque, and both live in the bottom band the arrows' own rail
   * reaches — a body off the bottom-left put its pill entirely inside the
   * hint, and a body straight down put its dart under the selection bar,
   * where the bar's own pointer-events made it unclickable too.
   *
   * Measured off a ResizeObserver rather than per frame: the hint's box is
   * effectively constant and the bar's changes only when the selection
   * count's width does, so reading it on the arrows' render path would be
   * a forced layout sixty times a second for a number that almost never
   * moves. Rects are relative to the layer, which is the arrows' own
   * coordinate space (both it and the overlay are `inset: 0`).
   */
  const [edgeArrowObstacles, setEdgeArrowObstacles] = useState<
    readonly StarMapEdgeObstacle[]
  >([]);
  const hasSelection = selection.size > 0;
  useLayoutEffect(() => {
    const layer = layerRef.current;
    if (!layer) return;
    const measure = () => {
      const origin = layer.getBoundingClientRect();
      const next: StarMapEdgeObstacle[] = [];
      for (const element of [keyHintRef.current, selectionBarRef.current]) {
        if (!element) continue;
        const rect = element.getBoundingClientRect();
        if (!(rect.width > 0) || !(rect.height > 0)) continue;
        next.push({
          left: rect.left - origin.left,
          top: rect.top - origin.top,
          right: rect.right - origin.left,
          bottom: rect.bottom - origin.top,
        });
      }
      setEdgeArrowObstacles((current) =>
        current.length === next.length
        && current.every(
          (box, index) =>
            box.left === next[index].left
            && box.top === next[index].top
            && box.right === next[index].right
            && box.bottom === next[index].bottom,
        )
          ? current
          : next,
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    for (const element of [keyHintRef.current, selectionBarRef.current]) {
      if (element) observer.observe(element);
    }
    return () => observer.disconnect();
    // `hasSelection` swaps the selection bar in and out, so the observed
    // element set changes with it; the viewport size moves both boxes.
  }, [hasSelection, viewportSize.height, viewportSize.width]);
  /** The live sweep rect, while a marquee drag is in flight. */
  const [marquee, setMarquee] = useState<SnapRect | undefined>(undefined);

  /**
   * A card key names its owning instance, and the local instance's durable
   * id only arrives with federation health — until then the local cloud is
   * keyed "local". A selection swept in that window points at a cloud that
   * no longer exists the moment health lands: the counter keeps counting,
   * no card paints as selected, and the kebab finds nothing of it to act
   * on. Drop it, the same way a card withholds dragging until the durable
   * id is known rather than persisting against the placeholder.
   */
  useEffect(() => {
    setSelection((current) => (current.size > 0 ? new Set() : current));
  }, [localInstanceId]);

  const onRefreshLocalThreads = props.onRefreshLocalThreads ?? localFeed.refresh;
  /**
   * Refresh whichever cloud owns a thread. Archive removes it from the
   * owning instance, so the map has to re-fetch rather than guess.
   */
  const refreshOwner = useCallback(
    async (instanceId: string): Promise<void> => {
      if (instanceId === localInstanceId) {
        await onRefreshLocalThreads?.();
      } else {
        await refreshRemoteInstance(instanceId);
      }
    },
    [localInstanceId, onRefreshLocalThreads, refreshRemoteInstance],
  );

  /**
   * Every card on the map by selection key, so a set of keys can be turned
   * back into the threads it stands for. Built from the slice each lane
   * actually renders, which is the same slice a marquee can sweep.
   */
  const targetsByCardKey = useMemo(() => {
    const result = new Map<string, StarMapCardTarget>();
    for (const [instanceId, lane] of lanes) {
      for (const thread of lane.threads.slice(0, lane.count)) {
        result.set(
          `${instanceId}::${buildThreadIdentityKey(thread.source, thread.id)}`,
          { instanceId, thread },
        );
      }
    }
    return result;
  }, [lanes]);

  /**
   * The selection resolved to cards, once per render rather than once per
   * card. Every card's kebab asks this same question, so resolving it in
   * `cardMenuTargets` made the render quadratic in a selection an operator
   * can sweep to forty cards a cloud.
   */
  const selectedTargets = useMemo((): StarMapCardTargets => {
    const all: StarMapCardTarget[] = [];
    for (const key of selection) {
      // Keys that resolve to nothing are the load card, which is not a
      // thread, and cards no longer on the map — filtered out, or on an
      // instance that dropped. Both fall out of the action rather than
      // failing it; the same reasoning as `commitSelectionMove`.
      const target = targetsByCardKey.get(key);
      if (target) all.push(target);
    }
    return {
      all,
      unseen: all.filter((target) => target.thread.inbox.inInbox),
    };
  }, [selection, targetsByCardKey]);

  /**
   * The cards a kebab action applies to. A menu opened on a card that is
   * part of the selection acts on the whole selection — the same rule the
   * thread list's context menu follows — because the gesture that visibly
   * gathered five cards must not be silently discarded by the menu that
   * comes next. A menu opened on a card outside the selection acts on that
   * card alone, and leaves the selection where it was.
   */
  const cardMenuTargets = useCallback(
    (
      thread: NavigationThreadSummary,
      instanceId: string,
    ): StarMapCardTargets => {
      const threadKey = buildThreadIdentityKey(thread.source, thread.id);
      if (
        selection.has(`${instanceId}::${threadKey}`)
        && selectedTargets.all.length > 0
      ) {
        return selectedTargets;
      }
      const self = [{ instanceId, thread }];
      return {
        all: self,
        unseen: thread.inbox.inInbox ? self : NO_CARD_TARGETS,
      };
    },
    [selectedTargets, selection],
  );

  /** Take one card out of the selection, for when it leaves for good. */
  const dropFromSelection = useCallback((target: StarMapCardTarget) => {
    const key = `${target.instanceId}::${buildThreadIdentityKey(
      target.thread.source,
      target.thread.id,
    )}`;
    setSelection((current) => {
      if (!current.has(key)) return current;
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  }, []);

  /**
   * Run one per-thread mutation across a menu's targets. Settles as a
   * group so a single failing card cannot cancel the rest, reports what
   * failed rather than swallowing it, and refreshes each owning cloud
   * once — including after a partial failure, where the map is now out of
   * date for whichever cards did land.
   */
  const runOnCardTargets = useCallback(
    (options: {
      /**
       * The sentence before the reason, unpunctuated. It takes the counts
       * because "could not archive" across four cards has to say how many
       * of them are still sitting there.
       */
      describeFailure: (failed: number, total: number) => string;
      run: (target: StarMapCardTarget) => Promise<unknown> | undefined;
      targets: readonly StarMapCardTarget[];
      onComplete?: () => void;
    }) => {
      const targets = [...options.targets];
      void Promise.allSettled(
        targets.map((target) => options.run(target) ?? Promise.resolve()),
      ).then((results) => {
        const failures = results.filter(
          (result): result is PromiseRejectedResult =>
            result.status === "rejected",
        );
        if (failures.length > 0) {
          const summary = options.describeFailure(
            failures.length,
            targets.length,
          );
          // Only the first reason: several cards failing the same way is
          // the common case, and a stack of near-identical sentences buries
          // the count that says how much of the action survived.
          const detail =
            failures[0].reason instanceof Error
              ? failures[0].reason.message
              : undefined;
          setCardError(detail ? `${summary}: ${detail}` : `${summary}.`);
        }
        options.onComplete?.();
        for (const instanceId of new Set(
          targets.map((target) => target.instanceId),
        )) {
          void refreshOwner(instanceId);
        }
      });
    },
    [refreshOwner],
  );

  const cardMenuActions = useCallback(
    (
      thread: NavigationThreadSummary,
      instanceId: string,
    ): StarMapCardMenuAction[] => {
      const targets = cardMenuTargets(thread, instanceId);
      const actions: StarMapCardMenuAction[] = [
        {
          key: "open-full",
          // Single-target on purpose: a selection is a set of things to act
          // on, not a set of windows to open.
          label: "Open in full view",
          onSelect: () => openThreadFully(thread),
        },
      ];
      if (desktopApi?.renameThread) {
        actions.push({
          key: "rename",
          // Single-target like "Open in full view", and for the same kind
          // of reason: one name across five cards is not a rename, it is
          // five threads the operator can no longer tell apart.
          label: "Rename thread…",
          onSelect: () => setRenameTarget({ instanceId, thread }),
        });
      }
      // The unread subset, not the whole selection: an already-seen card
      // has nothing to mark, and the count says so. Same shape as the
      // thread list's `bulkArchivableThreads`.
      const unseenTargets = targets.unseen;
      if (desktopApi?.markThreadSeen && unseenTargets.length > 0) {
        actions.push({
          key: "mark-seen",
          label:
            unseenTargets.length > 1
              ? `Mark ${unseenTargets.length} threads as seen`
              : "Mark as seen",
          onSelect: () => {
            runOnCardTargets({
              describeFailure: (failed, total) =>
                total === 1
                  ? "Could not mark that thread seen"
                  : `Could not mark ${failed} of ${total} threads seen`,
              run: (target) =>
                desktopApi.markThreadSeen?.({
                  backend: target.thread.source,
                  federationTarget:
                    target.thread.federation?.ref.target
                    ?? readRendererFederationTarget(),
                  threadId: target.thread.id,
                  // At the thread's own last update, as the thread list
                  // writes it. Without it the store keeps the old
                  // watermark, and the next snapshot brings the cookie back.
                  ...threadSeenWatermark(target.thread.updatedAt, false),
                }),
              targets: unseenTargets,
            });
          },
        });
      }
      // The mirror of the entry above, over the complement of that subset:
      // a card already showing its cookie has nothing to mark unread. A
      // thread with no `updatedAt` is skipped because unread is expressed
      // by moving the seen watermark behind it, and there is nothing to
      // move it behind.
      const seenTargets = targets.all.filter(
        (target) =>
          !target.thread.inbox.inInbox && target.thread.updatedAt !== undefined,
      );
      if (desktopApi?.markThreadSeen && seenTargets.length > 0) {
        actions.push({
          key: "mark-unread",
          label:
            seenTargets.length > 1
              ? `Mark ${seenTargets.length} threads as unread`
              : "Mark as unread",
          onSelect: () => {
            runOnCardTargets({
              describeFailure: (failed, total) =>
                total === 1
                  ? "Could not mark that thread unread"
                  : `Could not mark ${failed} of ${total} threads unread`,
              run: (target) =>
                desktopApi.markThreadSeen?.({
                  backend: target.thread.source,
                  federationTarget:
                    target.thread.federation?.ref.target
                    ?? readRendererFederationTarget(),
                  threadId: target.thread.id,
                  // One tick behind the thread's own timestamp: the same
                  // watermark the thread list writes, so both surfaces
                  // mean the same thing by "unread".
                  ...threadSeenWatermark(target.thread.updatedAt ?? 0, true),
                }),
              targets: seenTargets,
            });
          },
        });
      }
      // Cards may be dragged out past the detent on purpose — an island of
      // threads off to one side — and a lane does not pan, so a card pulled
      // beyond the window has no other way back to its cloud.
      //
      // Scoped to the lens on screen: each radial lens keeps its own row
      // (`arrangementThreadKey`), so reading the raw key offered no reset
      // for a card placed in the Projects lens and, when the thread also
      // carried an Instances offset, reset THAT one while the card under
      // the menu stayed where it was.
      const positionRow = arrangementThreadKey(
        buildThreadIdentityKey(thread.source, thread.id),
      );
      if (
        desktopApi?.setStarMapCardPosition
        && arrangement.offsetFor(instanceId, positionRow)
      ) {
        actions.push({
          key: "reset-position",
          label: "Reset position",
          onSelect: () =>
            arrangement.setCardPosition(instanceId, positionRow, null),
        });
      }
      if (desktopApi?.archiveThread) {
        actions.push({
          danger: true,
          key: "archive",
          label:
            targets.all.length > 1
              ? `Archive ${targets.all.length} threads`
              : "Archive thread",
          onSelect: () => {
            const keys = targets.all.map(({ instanceId, thread }) => starMapWorkspaceCardKey({
              instanceId, threadKey: buildThreadIdentityKey(thread.source, thread.id),
            }));
            let archived: Array<{ target: StarMapCardTarget; archivedAt: number }> = [];
            // Hide the cards NOW, all of them. A remote feed refreshes on
            // its own cadence, and an Archive that visibly does nothing
            // until the next tick reads as a broken button.
            setArchivedThreadKeys((current) => {
              const next = new Set(current);
              for (const key of keys) next.add(key);
              return next;
            });
            runOnCardTargets({
              onComplete: () => {
                const restore = desktopApi.restoreThread;
                if (!archived.length || !restore) return;
                const single = archived.length === 1 ? archived[0] : undefined;
                pushThreadUndo({
                  title: single ? "Thread archived" : `${archived.length} threads archived`,
                  message: single?.target.thread.title,
                  run: async () => {
                    const results = await Promise.allSettled(archived.map(({ target: { instanceId, thread }, archivedAt }) => restore({
                      backend: thread.source,
                      threadId: thread.id,
                      expectedArchivedAt: archivedAt,
                      federationTarget: thread.federation?.ref.target
                        ?? (instanceId !== localInstanceId ? { scope: "remote", instanceId } : undefined),
                    })));
                    const failures: typeof archived = [];
                    let skipped = 0;
                    const restoredKeys = new Set<string>();
                    const owners = new Set<string>();
                    let firstError: unknown;
                    for (const [index, result] of results.entries()) {
                      const record = archived[index]!;
                      const { target } = record;
                      if (result.status === "rejected") {
                        const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
                        if (message.includes(ARCHIVE_UNDO_SUPERSEDED_MESSAGE)) {
                          skipped += 1;
                          continue;
                        }
                        failures.push(record);
                        firstError ??= message;
                      } else {
                        owners.add(target.instanceId);
                        restoredKeys.add(starMapWorkspaceCardKey({
                          instanceId: target.instanceId,
                          threadKey: buildThreadIdentityKey(target.thread.source, target.thread.id),
                        }));
                      }
                    }
                    archived = failures;
                    const responses = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
                    for (const notice of detachedRestoreNotices(responses, single?.target.thread.title)) showUndoNotice(notice);
                    if (restoredKeys.size) setArchivedThreadKeys((current) => new Set([...current].filter((key) => !restoredKeys.has(key))));
                    for (const instanceId of owners) void refreshOwner(instanceId);
                    if (failures.length) return { retry: true, message: String(firstError) };
                    if (skipped) return { message: ARCHIVE_UNDO_SUPERSEDED_MESSAGE, undone: restoredKeys.size > 0 };
                    if (single) {
                      const { instanceId, thread } = single.target;
                      return { threadLink: {
                        backend: thread.source, threadId: thread.id, title: thread.title,
                        ...(instanceId !== localInstanceId ? { instanceId } : {}),
                      } };
                    }
                  },
                });
              },
              describeFailure: (failed, total) =>
                total === 1
                  ? "Could not archive that thread"
                  : `Could not archive ${failed} of ${total} threads`,
              run: (target) => {
                const threadKey = buildThreadIdentityKey(
                  target.thread.source,
                  target.thread.id,
                );
                return desktopApi
                  .archiveThread?.({
                    backend: target.thread.source,
                    federationTarget:
                      target.thread.federation?.ref.target
                      ?? (target.instanceId !== localInstanceId ? { scope: "remote", instanceId: target.instanceId } : readRendererFederationTarget()),
                    threadId: target.thread.id,
                  })
                  .then(({ archivedAt }) => {
                    const federationTarget =
                      target.thread.federation?.ref.target;
                    const ownerInstanceId =
                      federationTarget
                      && isRemoteFederationTarget(federationTarget)
                        ? federationTarget.instanceId
                        : localInstanceId;
                    chatCards.close(
                      starMapWorkspaceCardKey({
                        instanceId: ownerInstanceId,
                        threadKey,
                      }),
                    );
                    // An archived card is gone for good, unlike one a
                    // filter or a flapping instance takes off the map, so
                    // the selection drops it rather than counting it
                    // forever. Per card and on success only: a card whose
                    // archive was refused is still sitting there, and
                    // still selected.
                    archived.push({ target, archivedAt });
                    dropFromSelection(target);
                  })
                  .catch((error: unknown) => {
                    // This archive did not happen; that card comes back.
                    // Per card, so one refusal out of five does not undo
                    // the four that worked.
                    setArchivedThreadKeys((current) => {
                      const next = new Set(current);
                      next.delete(starMapWorkspaceCardKey({ instanceId: target.instanceId, threadKey }));
                      return next;
                    });
                    // Rethrown so the run still counts as a failure and
                    // reports through the summary above.
                    throw error;
                  });
              },
              targets: targets.all,
            });
          },
        });
      }
      return actions;
    },
    [
      arrangement,
      arrangementThreadKey,
      cardMenuTargets,
      chatCards,
      desktopApi,
      dropFromSelection,
      localInstanceId,
      openThreadFully,
      pushThreadUndo,
      refreshOwner,
      runOnCardTargets,
      showUndoNotice,
    ],
  );

  const linkState = (peerId: string) => {
    const status = peerById.get(peerId)?.status
      ?? (peerId === localInstanceId ? "connected" : "disconnected");
    return status;
  };

  const [activeGuides, setActiveGuides] = useState<AlignmentGuide[]>([]);

  /**
   * Every visible card as an absolute canvas rect, keyed so a dragging
   * card can exclude itself. Absolute rather than cloud-local so cards
   * belonging to different instances can still align with each other —
   * the operator sees one map, not several coordinate systems.
   *
   * Empty under the projects lens, which draws none of these bodies: its
   * cards sit on project arms instead, and `bodies` still reports the lane
   * geometry they are NOT at. Measuring a sweep against rects nothing is
   * painted at selects cards the operator cannot see — harmless while the
   * selection only moved cards (the lens has no drag), and not harmless at
   * all now that the kebab acts on it.
   */
  const cardRects = useMemo(() => {
    const rects = new Map<string, SnapRect>();
    for (const position of projectsMode ? [] : bodies) {
      // The load card is placed by hand like any other, so it belongs in the
      // same geometry: cards align to it, guides draw against it, and a
      // marquee sweeps it up. Keyed by its POSITION entry so the shared
      // group-move commit writes to the right arrangement row.
      if (position.loadSlot) {
        const loadOffset = arrangement.offsetFor(
          position.instanceId,
          STAR_MAP_LOAD_CARD_POSITION_KEY,
        );
        rects.set(
          `${position.instanceId}::${STAR_MAP_LOAD_CARD_POSITION_KEY}`,
          {
            x:
              position.x
              + position.loadSlot.dx
              + (loadOffset?.dx ?? 0)
              - position.cardWidth / 2,
            y: position.loadSlot.dy + (loadOffset?.dy ?? 0) + position.y,
            width: position.cardWidth,
            height: STAR_MAP_LOAD_CARD_HEIGHT,
          },
        );
      }
      const lane = lanes.get(position.instanceId);
      if (!lane) continue;
      const visible = lane.threads.slice(0, lane.count);
      visible.forEach((thread, index) => {
        const slot = position.slots[index];
        if (!slot) return;
        const threadKey = buildThreadIdentityKey(thread.source, thread.id);
        const offset = arrangement.offsetFor(position.instanceId, threadKey);
        // Placed cards anchor to their cloud centre in the cluster lens —
        // the same rule the render path applies — so their rects land
        // where the cards actually paint.
        const cardCluster =
          offset !== undefined && position.clusterIndexByCard !== undefined
            ? position.clusters?.[position.clusterIndexByCard[index]]
            : undefined;
        const anchor = cardCluster
          ? { dx: cardCluster.center.x, dy: cardCluster.center.y }
          : slot;
        // `||`, not `??`: an unmeasured card reports 0, and a zero-height
        // rect is invisible to both snapping and selection.
        const height = lane.heights[index] || STAR_MAP_ESTIMATED_CARD_HEIGHT;
        rects.set(`${position.instanceId}::${threadKey}`, {
          // Cards are centred on their slot horizontally (marginLeft is
          // -width/2), so the rect's left edge is half a card back.
          x:
            position.x + anchor.dx + (offset?.dx ?? 0) - position.cardWidth / 2,
          y: position.y + anchor.dy + (offset?.dy ?? 0),
          width: position.cardWidth,
          height,
        });
      });
    }
    return rects;
  }, [arrangement, bodies, lanes, projectsMode]);

  /**
   * Latest card geometry and canvas extent, for callbacks defined above
   * them (opening a chat card beside its thread). Refs rather than deps so
   * those callbacks stay stable across every snapshot.
   */
  /**
   * Card geometry for the projects lens, which seats its cards around
   * project bodies rather than instance bodies and so appears nowhere in
   * `cardRects`.
   *
   * Kept separate rather than folded into that map because `cardRects` is
   * the drag/snap geometry, and cards in this lens deliberately do not
   * move (a project is not an instance, so there is no arrangement row to
   * persist an offset to).
   *
   * Read for the two things that are about where a card IS rather than
   * where it may be dragged to: flying the camera to a card the operator
   * asked for, and sweeping a marquee over it. Both reach it through
   * `flightRects`.
   */
  const projectCardRects = useMemo(() => {
    const rects = new Map<string, SnapRect>();
    if (!projectsMode) return rects;
    for (const [cardKey, seat] of projectSeats) {
      const offset = projectOffsets.get(cardKey);
      const base = projectBaseSlot(seat, offset);
      // Where it actually paints: the card draws at its base plus the
      // offset it holds, so the rect readers snap, fly and sweep against
      // has to be the same sum.
      const anchor = {
        dx: base.dx + (offset?.dx ?? 0),
        dy: base.dy + (offset?.dy ?? 0),
      };
      // See `cardRects`: an unmeasured card reports 0, and a zero-height
      // rect would centre the camera on the card's top edge.
      const height =
        cardHeights.get(seat.threadKey) || STAR_MAP_ESTIMATED_CARD_HEIGHT;
      rects.set(cardKey, {
        // Cloud slots hang from the card's TOP edge, and the cards are
        // drawn from the same slots, so the rect follows suit — the
        // ring-centred form this replaced described a different card.
        x: seat.placement.x + anchor.dx - ORBIT_CARD_WIDTH / 2,
        y: seat.placement.y + anchor.dy,
        width: ORBIT_CARD_WIDTH,
        height,
      });
    }
    return rects;
  }, [cardHeights, projectOffsets, projectSeats, projectsMode]);

  /** Where every card the current lens draws sits, by card key. */
  const flightRects = projectsMode ? projectCardRects : cardRects;
  const flightRectsRef = useRef(flightRects);
  flightRectsRef.current = flightRects;

  const resolveWorkspaceAnchor = useCallback(
    (anchor: StarMapWorkspaceAnchor) => {
      if (anchor.kind === "canvas") {
        return { point: { x: 0, y: 0 }, basis: "anchor" as const };
      }
      if (props.desktopApi?.readFederationHealth && health === undefined) return null;
      const owner = peers.find((peer) => peer.id === anchor.instanceId);
      if (owner?.status === "connected"
        && owner.capabilities.includes("thread_navigation")
        && props.desktopApi?.getNavigationQueryPage
        && !remote.threadsByInstance.has(owner.id)
        && !remote.unreachableInstanceIds.has(owner.id)) return null;
      if (anchor.kind === "thread") {
        const rect = flightRects.get(
          starMapWorkspaceCardKey({
            instanceId: anchor.instanceId,
            threadKey: anchor.threadKey,
          }),
        );
        if (rect) {
          return {
            point: { x: rect.x, y: rect.y },
            basis: "anchor" as const,
          };
        }
        const ownerBody = bodies.find(
          (candidate) => candidate.instanceId === anchor.instanceId,
        );
        return ownerBody
          ? {
              point: { x: ownerBody.x, y: ownerBody.y },
              basis: "instance" as const,
            }
          : undefined;
      }
      const body = bodies.find(
        (candidate) => candidate.instanceId === anchor.instanceId,
      );
      return body
        ? {
            point: { x: body.x, y: body.y },
            basis: "anchor" as const,
          }
        : undefined;
    },
    [bodies, flightRects, health, peers, props.desktopApi, remote.threadsByInstance, remote.unreachableInstanceIds],
  );
  resolveWorkspaceAnchorRef.current = resolveWorkspaceAnchor;

  useLayoutEffect(() => {
    if (!chatCards.hydrated) return;
    // Orbit bounds can move every owner when another peer arrives. Show the
    // early relative placement, but rebase it until initial geometry settles.
    // Explicit user movement clears pendingAnchorRestore in the card store.
    chatCards.resolveRestoredAnchors(resolveWorkspaceAnchor, federationLayoutReady);
  }, [chatCards, federationLayoutReady, resolveWorkspaceAnchor]);

  /**
   * A lens switch moves every thread card, so it moves the chat cards too.
   *
   * The two radial lenses draw the same thread in completely different
   * places — around its instance, or around its project — while a chat
   * card holds one rect. Left alone the card stays at coordinates that
   * belonged to the other lens and reads as stranded in open sky, which
   * is exactly what it is.
   *
   * Only on a CHANGE: the first pass belongs to the restore above, which
   * runs against the rects the snapshot was written from.
   */
  const rebasedLayoutRef = useRef<StarMapViewPreferences["layout"] | undefined>(
    undefined,
  );
  useLayoutEffect(() => {
    if (!chatCards.hydrated || !federationLayoutReady) return;
    const previous = rebasedLayoutRef.current;
    if (previous === preferences.layout) return;
    rebasedLayoutRef.current = preferences.layout;
    if (previous === undefined) return;
    chatCards.beginAnchorRebase();
  }, [chatCards, federationLayoutReady, preferences.layout]);

  /**
   * The one place a summon cannot reach on its own: a cloud in the orbit
   * lens caps its cards per PROJECT, and seating a summoned thread first in
   * the instance's feed only puts it first in its bucket — a child in a long
   * parent group can still land past the cap. Unfold each cloud folding one
   * of these threads exactly as its "+N more" chip would, and let the next
   * layout answer with a rect.
   *
   * Only folded clouds are touched, so a second pass cannot fold one back.
   */
  const unfoldOrbitCloudsHolding = useCallback(
    (threadKeys: ReadonlySet<string>): void => {
      if (!orbitMode || !clusterClouds) return;
      for (const [instanceId, cloud] of clusterClouds) {
        for (const cluster of cloud.clusters) {
          if (
            cluster.visibleCount < cluster.threads.length
            && cluster.threads.some((thread) =>
              threadKeys.has(buildThreadIdentityKey(thread.source, thread.id)),
            )
          ) {
            toggleClusterExpanded(instanceId, cluster.key);
          }
        }
      }
    },
    [clusterClouds, orbitMode, toggleClusterExpanded],
  );

  useEffect(() => {
    if (!pendingFlight) return;
    const rect = rectForThreadKey(flightRects, pendingFlight);
    if (!rect) {
      unfoldOrbitCloudsHolding(new Set([pendingFlight]));
      return;
    }
    setPendingFlight(undefined);
    // Arriving somewhere is the operator moving the view, so the map stops
    // re-centring itself on content changes from here on — the same claim a
    // drag or a camera key makes.
    operatorMovedViewRef.current = true;
    flight.flyTo(
      starMapViewFocusedOn({
        rect,
        canvas: { width: panZoomCanvas.width, height: panZoomCanvas.height },
        viewport: { width: viewportSize.width, height: viewportSize.height },
        scale: starMapFlightScale(viewRef.current.scale),
        // Same latent hole the edge arrows made systematic: a ⌘K pick of a
        // card near the top of a lane column would otherwise open sky above
        // the headers. A cap, so a card deep in a column still travels.
        topAnchored: topAnchoredView,
      }),
    );
    // Canvas and viewport enter as their measurements rather than as the
    // objects holding them: `panZoomCanvas` is rebuilt every render in the
    // radial lenses, and an effect keyed on its identity would re-run on
    // every streamed update. Same shape as the wheel listener above.
  }, [
    flight,
    flightRects,
    panZoomCanvas.width,
    panZoomCanvas.height,
    pendingFlight,
    topAnchoredView,
    unfoldOrbitCloudsHolding,
    viewportSize.width,
    viewportSize.height,
  ]);

  /**
   * The card a pick just landed on, by thread key. Wears a brief ring so
   * the answer is visible: the camera centres the card, but "the middle of
   * the window" is not something the eye reads off a field of forty
   * identical cards.
   */
  const [locatedThreadKey, setLocatedThreadKey] = useState<string>();
  /**
   * The timers that drop the ring and give up on a pending flight. One of
   * each: a newer pick replaces the older one's timer, and an unmount
   * cancels both rather than leaving them to call setters on a dead fiber.
   */
  const summonTimersRef = useRef<{ located?: number; pendingFlight?: number }>(
    {},
  );
  useEffect(() => {
    const timers = summonTimersRef.current;
    return () => {
      window.clearTimeout(timers.located);
      window.clearTimeout(timers.pendingFlight);
    };
  }, []);

  /**
   * Cards an Agent ringed with `highlight_star_map_threads`, by thread key:
   * "these are the ones I mean", held while it asks the operator. Cleared by
   * the Agent, by its next highlight, or by a click on empty sky - the same
   * gesture that drops the operator's own selection.
   *
   * Thread keys, not card keys, like `locatedThreadKey`: the ring should
   * survive a lens change, which moves every card to a new card key.
   */
  const [highlightedThreadKeys, setHighlightedThreadKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());

  /**
   * Pick a result: put the card on the map if it is not there, then fly to
   * it. Both halves matter — a search that only moved the camera would fly
   * to empty sky whenever a chip, a cap, or a stale peer feed was the
   * reason the operator could not find the card by eye.
   */
  const flyToThread = useCallback(
    (thread: NavigationThreadSummary) => {
      const threadKey = buildThreadIdentityKey(thread.source, thread.id);
      if (!rectForThreadKey(flightRects, threadKey)) {
        setSummonedThreads((current) => {
          const next = new Map(current);
          next.set(threadKey, thread);
          return next;
        });
        markThreadEntering(threadKey);
      }
      setLocatedThreadKey(threadKey);
      const timers = summonTimersRef.current;
      window.clearTimeout(timers.located);
      timers.located = window.setTimeout(() => {
        timers.located = undefined;
        setLocatedThreadKey((current) =>
          current === threadKey ? undefined : current,
        );
      }, STAR_MAP_LOCATED_MS);
      setPendingFlight(threadKey);
      // A destination that never produces a rect must not sit waiting for
      // one: an unrelated snapshot minutes later would otherwise fly the
      // map somewhere the operator has long stopped expecting.
      window.clearTimeout(timers.pendingFlight);
      timers.pendingFlight = window.setTimeout(() => {
        timers.pendingFlight = undefined;
        setPendingFlight((current) =>
          current === threadKey ? undefined : current,
        );
      }, STAR_MAP_SUMMON_TIMEOUT_MS);
    },
    [flightRects, markThreadEntering],
  );

  /**
   * A thread the [+] intake just created, waiting for the feed that owns it
   * to hand us a summary. Intake answers with ids, not a
   * `NavigationThreadSummary`, and every reveal below needs the summary —
   * so the reveal cannot happen in the response handler.
   */
  const [pendingIntakeReveal, setPendingIntakeReveal] =
    useState<StarMapIntakeReveal>();

  /**
   * Land the operator on the thread they just asked for. Creating a thread
   * and then leaving the operator to find its card is the map's version of
   * opening a file and not showing it: the intake knows exactly which card
   * is new, and it is the only moment when that is true.
   *
   * Deferred to the feed rather than done in the response handler, because
   * both halves of the reveal — flying to the card and opening its chat —
   * need the thread summary, which arrives on the next refresh.
   */
  useEffect(() => {
    if (!pendingIntakeReveal) return;
    const thread = findStarMapIntakeRevealTarget({
      localInstanceId,
      localThreads,
      remoteThreadsByInstance: remote.threadsByInstance,
      reveal: pendingIntakeReveal,
    });
    if (!thread) return;
    setPendingIntakeReveal(undefined);
    // Mark entering HERE, not when intake answered: the mark is dropped on a
    // 2s timer and the card cannot render until this refresh lands, so a
    // slower-than-2s refresh would leave the arrival with no animation.
    markThreadEntering(pendingIntakeReveal.threadKey);
    flyToThread(thread);
    openThread(thread);
  }, [
    flyToThread,
    localInstanceId,
    localThreads,
    markThreadEntering,
    openThread,
    pendingIntakeReveal,
    remote.threadsByInstance,
  ]);

  /**
   * Give up on a reveal whose thread never reached a feed. Without this the
   * effect above stays armed, and an unrelated refresh minutes later flies
   * the map somewhere the operator stopped expecting.
   */
  useEffect(() => {
    if (!pendingIntakeReveal) return;
    const timer = window.setTimeout(() => {
      setPendingIntakeReveal(undefined);
    }, STAR_MAP_INTAKE_REVEAL_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [pendingIntakeReveal]);

  /**
   * The bodies the edge arrows can point at, in the current lens: every
   * instance in the radial and lane lenses, every project sun in
   * Projects. Canvas units, like the bodies themselves. The arrows only
   * want a point, a name and an icon, so this is a projection of the
   * layout rather than the layout — the overlay re-renders on every
   * gesture frame and should hold nothing it does not read.
   */
  const edgeArrowTargets = useMemo((): StarMapEdgeArrowTarget[] => {
    if (projectsMode) {
      const labelByKey = new Map(
        projects.map((project) => [project.key, project.label]),
      );
      return projectLayout.projects.map((placement) => {
        const label = labelByKey.get(placement.key) ?? placement.key;
        return {
          key: `project:${placement.key}`,
          x: placement.x,
          y: placement.y,
          label,
          kind: "project" as const,
          labelWidth: estimateStarMapEdgeLabelWidth(label, { icon: true }),
        };
      });
    }
    return bodies.map((body) => {
      const parts = displayLabelPartsById.get(body.instanceId);
      const machine = parts?.shortLabel ?? parts?.label ?? body.instanceId;
      const label = parts?.profileName ? `${machine} / ${parts.profileName}` : machine;
      const fullLabel = displayLabelById.get(body.instanceId);
      const icon = celestialIcons.iconFor(
        body.instanceId === localInstanceId ? undefined : body.instanceId,
      );
      return {
        key: `instance:${body.instanceId}`,
        x: body.x,
        y: body.y,
        label,
        ...(fullLabel && fullLabel !== label ? { fullLabel } : {}),
        kind: "instance" as const,
        icon,
        labelWidth: estimateStarMapEdgeLabelWidth(label, {
          icon: icon !== undefined,
        }),
      };
    });
  }, [
    bodies,
    celestialIcons,
    displayLabelById,
    displayLabelPartsById,
    localInstanceId,
    projectLayout,
    projects,
    projectsMode,
  ]);

  /**
   * An edge arrow's click: fly to the body it points at.
   *
   * Flies now rather than arming `pendingFlight`: the arrow was drawn
   * from the body's current geometry, so there is somewhere to fly to by
   * definition. At the operator's own zoom, not the ⌘K landing zoom — a
   * body is legible at every zoom the map allows, and someone looking at
   * the fleet from far out asked to be taken to a body, not to be zoomed
   * in on it.
   */
  const flyToEdgeTarget = useCallback(
    (target: StarMapEdgeArrowTarget) => {
      // A ⌘K pick still waiting for its card would otherwise land later
      // and fly the map away again.
      setPendingFlight(undefined);
      // Arriving somewhere is the operator moving the view — the same
      // claim a drag, a camera key and a ⌘K flight make.
      operatorMovedViewRef.current = true;
      // The arrow is about to be culled: it exists only while its body is
      // off-screen, and this flight brings the body back. Chromium focused
      // the button on mousedown, so without this the focused element is
      // removed mid-flight and focus lands on `document.body` — outside
      // the layer, whose Escape handler is a React `onKeyDown` and so
      // stops firing. `startCanvasPan` restores focus for exactly this
      // reason (see its own comment); this path owes the same.
      layerRef.current?.focus();
      flight.flyTo(
        starMapViewFocusedOn({
          rect: { x: target.x, y: target.y, width: 0, height: 0 },
          canvas: { width: panZoomCanvas.width, height: panZoomCanvas.height },
          viewport: { width: viewportSize.width, height: viewportSize.height },
          scale: viewRef.current.scale,
          topAnchored: topAnchoredView,
        }),
      );
    },
    [
      flight,
      panZoomCanvas.width,
      panZoomCanvas.height,
      topAnchoredView,
      viewportSize.width,
      viewportSize.height,
    ],
  );

  /**
   * Everything the ⌘K palette can search: this window's own threads and
   * every peer feed the map has fetched, deduped by identity (a pinned
   * remote thread appears in both). Archived threads are left out — the map
   * never draws one, so a hit that could only ever fly to nothing is worse
   * than no hit. The palette queries connected peers itself on top of this.
   */
  const searchThreads = useMemo(() => {
    // Rebuilt only while the palette is open: its inputs change with every
    // navigation snapshot, and an index nothing is reading is a pass over
    // the whole fleet's threads per snapshot for nobody.
    if (!jumpOpen) return [];
    const seen = new Set<string>();
    const rows: NavigationThreadSummary[] = [];
    const add = (thread: NavigationThreadSummary) => {
      if (thread.archivedAt !== undefined) return;
      const key = buildThreadIdentityKey(thread.source, thread.id);
      if (seen.has(key)) return;
      seen.add(key);
      rows.push(thread);
    };
    for (const thread of localThreads) add(thread);
    for (const threads of remote.threadsByInstance.values()) {
      for (const thread of threads) add(thread);
    }
    return rows;
  }, [jumpOpen, localThreads, remote]);

  /**
   * ⌘K opens the palette, and pressing it again backs out of a jump the
   * operator did not mean to start — the same toggle the main window's
   * shell owns. Bound on the window rather than the map layer because the
   * chord has to work from inside a chat card's composer too, which is
   * exactly where an operator is standing when they want to go elsewhere.
   */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!matchThreadJumpChord(event)) return;
      event.preventDefault();
      setJumpOpen((open) => !open);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  /**
   * What the operator can see, published to the main process for the
   * `read_star_map_view` Agent tool.
   *
   * Cloud membership, the `+N more` fold, the marquee selection and the
   * camera exist only in this component, so an Agent asked to act on "that
   * thread" or "the others in its cloud" has no other source for either
   * reference. The input is memoized and the snapshot is built inside the
   * publisher's throttle — this sits on the drag path.
   *
   * Reads `flightRects` rather than `cardRects` for the same reason the
   * camera does: it is the geometry of whichever lens is drawing, so the
   * projects lens reports its cards instead of reporting none.
   *
   * This input is assembled on every render, and a pan re-renders per
   * frame, so it stays a plain object over structures the render path
   * already holds. The collections the snapshot needs are derived inside
   * the builder, which runs at most once per publish window.
   */
  const openChatCardThreadKeys = useMemo(
    () =>
      new Set(
        chatCards.cards.map((card) =>
          buildThreadIdentityKey(card.thread.source, card.thread.id),
        ),
      ),
    [chatCards.cards],
  );

  const starMapViewInput = useMemo(
    () => ({
      surface: props.surface ?? ("window" as const),
      layout: preferences.layout,
      camera: view,
      viewport: viewportSize,
      filterSelection,
      hideOfflineInstances: preferences.hideOfflineInstances,
      hiddenInstanceCount,
      matchedThreadCount,
      localInstanceId,
      threadsByInstance: attentionByInstance,
      instanceLabels: displayLabelById,
      iconFor: celestialIcons.iconFor,
      clouds: clusterClouds,
      projects: projectsMode ? projects : undefined,
      projectClouds,
      overview,
      selection,
      openChatCardThreadKeys,
      highlightedThreadKeys,
      cardRects: flightRects,
      sessionKeys: props.sessionKeys,
    }),
    [
      attentionByInstance,
      celestialIcons,
      clusterClouds,
      displayLabelById,
      filterSelection,
      flightRects,
      hiddenInstanceCount,
      highlightedThreadKeys,
      localInstanceId,
      matchedThreadCount,
      openChatCardThreadKeys,
      preferences.hideOfflineInstances,
      preferences.layout,
      overview,
      projectClouds,
      projects,
      projectsMode,
      props.sessionKeys,
      props.surface,
      selection,
      view,
      viewportSize,
    ],
  );
  const { readView: readStarMapView } = useStarMapViewPublisher({
    desktopApi: props.desktopApi,
    input: starMapViewInput,
  });

  /**
   * An Agent's flight to a thread the map had not loaded, waiting for the
   * owning feed to bring its summary: `flyToThread` needs one to summon the
   * card. Settled exactly once - on arrival, on timeout, or on unmount.
   */
  const pendingAgentFlightRef = useRef<{
    target: Extract<StarMapFlightTarget, { kind: "thread" }>;
    open?: StarMapThreadOpenMode;
    settle: (response: StarMapFlightResponse) => void;
  }>(undefined);

  /**
   * The View menu's change, and an Agent's through `set_star_map_view`: one
   * path, so the two cannot disagree about what a lens change resets.
   */
  const applyPreferences = useCallback(
    (next: StarMapViewPreferences) => {
      // A lens change re-places every card. Every lens paints selected state
      // now, so a selection WOULD carry over intact — and that is the
      // problem: the cards are somewhere else entirely, and the operator is
      // left holding a selection they did not sweep on the map now in front
      // of them, which the kebab would then act on.
      if (next.layout !== preferences.layout) setSelection(new Set());
      setPreferences(next);
      writeStoredPreferences(next);
    },
    [preferences.layout],
  );

  /** The loaded summary for a thread an Agent named, from its owner's feed. */
  const findAgentFlightThread = useCallback(
    (target: StarMapThreadRef): NavigationThreadSummary | undefined => {
      const threadKey = buildThreadIdentityKey(target.backend, target.threadId);
      if (target.instanceId) {
        return findStarMapIntakeRevealTarget({
          localInstanceId,
          localThreads,
          remoteThreadsByInstance: remote.threadsByInstance,
          reveal: { instanceId: target.instanceId, threadKey },
        }) ?? summonedThreads.get(threadKey);
      }
      // No owner named: this instance first, as every thread tool resolves.
      const matches = (thread: NavigationThreadSummary) =>
        buildThreadIdentityKey(thread.source, thread.id) === threadKey;
      const local = localThreads.find(matches);
      if (local) return local;
      for (const threads of remote.threadsByInstance.values()) {
        const hit = threads.find(matches);
        if (hit) return hit;
      }
      return summonedThreads.get(threadKey);
    },
    [localInstanceId, localThreads, remote.threadsByInstance, summonedThreads],
  );

  /**
   * Land on a thread an Agent named, now that its summary is loaded, and
   * open it if asked. `demanded` marks a row the map only holds because the
   * command asked for it: kept on the map like a ⌘K summon, or it would
   * vanish the moment the ask is withdrawn.
   */
  const arriveForAgent = useCallback(
    (
      thread: NavigationThreadSummary,
      open: StarMapThreadOpenMode | undefined,
      demanded: boolean,
    ): StarMapFlightResponse => {
      const label = thread.title;
      // A full open leaves the map, so there is nothing to fly to first.
      if (open === "full") {
        openThreadFully(thread);
        return { ok: true, data: { target: "thread", label, opened: "full" } };
      }
      const threadKey = buildThreadIdentityKey(thread.source, thread.id);
      const summoned = demanded || !rectForThreadKey(flightRects, threadKey);
      if (demanded) {
        setSummonedThreads((current) => {
          if (current.get(threadKey) === thread) return current;
          const next = new Map(current);
          next.set(threadKey, thread);
          return next;
        });
      }
      flyToThread(thread);
      if (open === "card") openThread(thread);
      return {
        ok: true,
        data: {
          target: "thread",
          label,
          summoned,
          ...(open ? { opened: open } : {}),
        },
      };
    },
    [flightRects, flyToThread, openThread, openThreadFully],
  );

  /**
   * Fly where an Agent asked, and say what the camera went to.
   *
   * Never moves keyboard focus, unlike the edge arrows' flight: the operator
   * is usually typing into the manager's card while this runs, and taking
   * focus would pull the caret out from under them mid-sentence.
   */
  const flyForAgent = useCallback(
    async (
      target: StarMapFlightTarget,
      open?: StarMapThreadOpenMode,
    ): Promise<StarMapFlightResponse> => {
      const flyToRect = (rect: StarMapFlightRect, scale: number): void => {
        // A ⌘K pick still waiting for its card would otherwise land later
        // and fly the map away again.
        setPendingFlight(undefined);
        operatorMovedViewRef.current = true;
        flight.flyTo(
          starMapViewFocusedOn({
            rect,
            canvas: { width: panZoomCanvas.width, height: panZoomCanvas.height },
            viewport: { width: viewportSize.width, height: viewportSize.height },
            scale,
            topAnchored: topAnchoredView,
          }),
        );
      };
      const pointAt = (x: number, y: number): StarMapFlightRect => ({
        x,
        y,
        width: 0,
        height: 0,
      });

      if (target.kind === "instance") {
        const body = edgeArrowTargets.find(
          (candidate) => candidate.key === `instance:${target.instanceId}`,
        );
        if (!body) {
          return agentCommandFailure(
            "not_found",
            projectsMode
              ? "The projects lens draws no instance bodies. Fly to one of that instance's threads or clouds instead."
              : `Instance ${target.instanceId} is not on the map. It may be offline and hidden.`,
          );
        }
        flyToRect(pointAt(body.x, body.y), viewRef.current.scale);
        return { ok: true, data: { target: "instance", label: body.label } };
      }

      if (target.kind === "cloud") {
        // Resolved against the same view `read_star_map_view` reports, so
        // the key the Agent read is the key that matches here.
        const view = readStarMapView();
        const clouds = view.clouds.filter(
          (cloud) =>
            cloud.key === target.cloudKey
            && (
              !target.instanceId
              || cloud.instanceId === undefined
              || cloud.instanceId === target.instanceId
            ),
        );
        if (clouds.length > 1) {
          return agentCommandFailure(
            "invalid_arguments",
            `Cloud ${target.cloudKey} is drawn on ${clouds
              .map((cloud) => cloud.instanceLabel ?? cloud.instanceId)
              .join(", ")}. Pass instanceId to pick one.`,
          );
        }
        const cloud = clouds[0];
        const bounds = cloud
          ? boundsOfRects(
              view.threads
                .filter(
                  (thread) =>
                    thread.cloudKey === cloud.key
                    && (
                      cloud.instanceId === undefined
                      || thread.instanceId === cloud.instanceId
                    ),
                )
                .map((thread) => thread.rect),
            )
          : undefined;
        if (cloud && bounds) {
          flyToRect(
            bounds,
            starMapFramingScale({
              rect: bounds,
              viewport: viewportSize,
              current: viewRef.current.scale,
            }),
          );
          return { ok: true, data: { target: "cloud", label: cloud.label } };
        }
        // The projects lens draws each project as a sun too, and a project
        // whose cards are all folded away is still somewhere to fly.
        const sun = projectsMode
          ? edgeArrowTargets.find(
              (candidate) => candidate.key === `project:${target.cloudKey}`,
            )
          : undefined;
        if (sun) {
          flyToRect(pointAt(sun.x, sun.y), viewRef.current.scale);
          return { ok: true, data: { target: "cloud", label: sun.label } };
        }
        return agentCommandFailure(
          "not_found",
          cloud
            ? `Cloud ${cloud.label} has no cards on the map to fly to.`
            : `No cloud ${target.cloudKey} is on the map. Clouds change with the lens and filters, so read the view again.`,
        );
      }

      const threadKey = buildThreadIdentityKey(target.backend, target.threadId);
      const loaded = findAgentFlightThread(target);
      if (loaded) {
        return arriveForAgent(loaded, open, false);
      }
      pendingAgentFlightRef.current?.settle(
        agentCommandFailure("internal_error", "A newer flight replaced this one."),
      );
      return await new Promise<StarMapFlightResponse>((resolve) => {
        const settle = (response: StarMapFlightResponse): void => {
          if (pendingAgentFlightRef.current?.settle !== settle) return;
          pendingAgentFlightRef.current = undefined;
          window.clearTimeout(timer);
          setFlightDemand(undefined);
          resolve(response);
        };
        const timer = window.setTimeout(() => {
          settle(
            agentCommandFailure(
              "not_found",
              target.instanceId
                ? `Thread ${threadKey} could not be loaded onto the map. It may be archived, or its instance offline.`
                : `Thread ${threadKey} is not on this instance. Pass instanceId for a thread on another instance.`,
            ),
          );
        }, STAR_MAP_AGENT_FLIGHT_LOAD_TIMEOUT_MS);
        pendingAgentFlightRef.current = {
          target,
          ...(open ? { open } : {}),
          settle,
        };
        setFlightDemand({
          backend: target.backend,
          threadId: target.threadId,
          ...(target.instanceId ? { ownerInstanceId: target.instanceId } : {}),
        });
      });
    },
    [
      arriveForAgent,
      edgeArrowTargets,
      findAgentFlightThread,
      flight,
      panZoomCanvas.height,
      panZoomCanvas.width,
      projectsMode,
      readStarMapView,
      topAnchoredView,
      viewportSize,
    ],
  );

  // The row an Agent's flight asked for has landed: fly to it now.
  useEffect(() => {
    const pending = pendingAgentFlightRef.current;
    if (!pending || !flightDemand) return;
    const thread = findAgentFlightThread(pending.target);
    if (!thread) return;
    pending.settle(arriveForAgent(thread, pending.open, true));
  }, [arriveForAgent, findAgentFlightThread, flightDemand]);

  /**
   * A highlight waiting for threads the map had not loaded. Unlike a flight
   * it settles with whatever arrived when time runs out: ringing four of
   * five cards and naming the fifth is a better answer than ringing none.
   * `expired` is set by the timer and read by the arrival effect, so the
   * answer is always built from the render that has the rows.
   */
  const pendingHighlightRef = useRef<{
    threads: StarMapThreadRef[];
    demandedKeys: ReadonlySet<string>;
    expired: boolean;
    settle: (response: StarMapHighlightResponse) => void;
  }>(undefined);
  const [highlightWaitExpiry, setHighlightWaitExpiry] = useState(0);

  /**
   * The ringed cards the camera has yet to frame, by thread key. A summoned
   * card has no rect until the next layout, so the framing waits for every
   * one of them - or, once `expired`, frames the ones that made it.
   */
  const [pendingHighlightFrame, setPendingHighlightFrame] = useState<{
    threadKeys: readonly string[];
    expired: boolean;
  }>();

  /** Ring what the Agent named and can be found, and say what was not. */
  const applyHighlight = useCallback(
    (
      threads: readonly StarMapThreadRef[],
      demandedKeys: ReadonlySet<string>,
    ): StarMapHighlightResponse => {
      const found = new Map<string, NavigationThreadSummary>();
      const missing: string[] = [];
      for (const ref of threads) {
        const threadKey = buildThreadIdentityKey(ref.backend, ref.threadId);
        const thread = findAgentFlightThread(ref);
        if (thread) found.set(threadKey, thread);
        else missing.push(threadKey);
      }
      if (found.size === 0) {
        return agentCommandFailure(
          "not_found",
          `None of those threads could be loaded onto the map: ${missing.join(", ")}. A peer's thread needs its instanceId.`,
        );
      }
      // Onto the map, and kept there: a card folded away or filtered out
      // cannot be ringed, and a row the highlight loaded leaves the feed
      // with the ask.
      setSummonedThreads((current) => {
        let next: Map<string, NavigationThreadSummary> | undefined;
        for (const [threadKey, thread] of found) {
          const needed =
            demandedKeys.has(threadKey)
            || !rectForThreadKey(flightRects, threadKey);
          if (!needed || current.get(threadKey) === thread) continue;
          next ??= new Map(current);
          next.set(threadKey, thread);
        }
        return next ?? current;
      });
      const highlighted = [...found.keys()];
      setHighlightedThreadKeys(new Set(highlighted));
      setPendingHighlightFrame({ threadKeys: highlighted, expired: false });
      return {
        ok: true,
        data: {
          highlightedThreadKeys: highlighted,
          ...(missing.length > 0 ? { missingThreadKeys: missing } : {}),
        },
      };
    },
    [findAgentFlightThread, flightRects],
  );

  const highlightForAgent = useCallback(
    async (threads: StarMapThreadRef[]): Promise<StarMapHighlightResponse> => {
      pendingHighlightRef.current?.settle(
        agentCommandFailure(
          "internal_error",
          "A newer highlight replaced this one.",
        ),
      );
      if (threads.length === 0) {
        setHighlightedThreadKeys(new Set());
        setPendingHighlightFrame(undefined);
        return { ok: true, data: { highlightedThreadKeys: [] } };
      }
      const unloaded = threads.filter((ref) => !findAgentFlightThread(ref));
      if (unloaded.length === 0) return applyHighlight(threads, new Set());
      return await new Promise<StarMapHighlightResponse>((resolve) => {
        const settle = (response: StarMapHighlightResponse): void => {
          if (pendingHighlightRef.current?.settle !== settle) return;
          pendingHighlightRef.current = undefined;
          window.clearTimeout(timer);
          setHighlightDemand([]);
          resolve(response);
        };
        const timer = window.setTimeout(() => {
          const pending = pendingHighlightRef.current;
          if (pending?.settle !== settle) return;
          pending.expired = true;
          setHighlightWaitExpiry((count) => count + 1);
        }, STAR_MAP_AGENT_FLIGHT_LOAD_TIMEOUT_MS);
        pendingHighlightRef.current = {
          threads,
          demandedKeys: new Set(
            unloaded.map((ref) =>
              buildThreadIdentityKey(ref.backend, ref.threadId),
            ),
          ),
          expired: false,
          settle,
        };
        setHighlightDemand(
          unloaded.map((ref) => ({
            backend: ref.backend,
            threadId: ref.threadId,
            ...(ref.instanceId ? { ownerInstanceId: ref.instanceId } : {}),
          })),
        );
      });
    },
    [applyHighlight, findAgentFlightThread],
  );

  // Every thread a highlight asked for has landed, or its time is up.
  useEffect(() => {
    const pending = pendingHighlightRef.current;
    if (!pending) return;
    if (
      !pending.expired
      && pending.threads.some((ref) => !findAgentFlightThread(ref))
    ) {
      return;
    }
    pending.settle(applyHighlight(pending.threads, pending.demandedKeys));
  }, [applyHighlight, findAgentFlightThread, highlightDemand, highlightWaitExpiry]);

  // A summoned card that never draws must not hold the framing forever.
  useEffect(() => {
    if (!pendingHighlightFrame || pendingHighlightFrame.expired) return;
    const timer = window.setTimeout(() => {
      setPendingHighlightFrame((current) =>
        current === pendingHighlightFrame
          ? { ...current, expired: true }
          : current,
      );
    }, STAR_MAP_SUMMON_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [pendingHighlightFrame]);

  // Frame every ringed card once they are drawn. Never takes focus, for the
  // same reason `flyForAgent` does not.
  useEffect(() => {
    if (!pendingHighlightFrame) return;
    const rects = pendingHighlightFrame.threadKeys.map((threadKey) =>
      rectForThreadKey(flightRects, threadKey),
    );
    if (!pendingHighlightFrame.expired && rects.some((rect) => !rect)) {
      unfoldOrbitCloudsHolding(
        new Set(
          pendingHighlightFrame.threadKeys.filter((_, index) => !rects[index]),
        ),
      );
      return;
    }
    setPendingHighlightFrame(undefined);
    const bounds = boundsOfRects(rects);
    if (!bounds) return;
    // A ⌘K pick still waiting for its card would otherwise land later and
    // fly the map away again.
    setPendingFlight(undefined);
    operatorMovedViewRef.current = true;
    flight.flyTo(
      starMapViewFocusedOn({
        rect: bounds,
        canvas: { width: panZoomCanvas.width, height: panZoomCanvas.height },
        viewport: { width: viewportSize.width, height: viewportSize.height },
        scale: starMapFramingScale({
          rect: bounds,
          viewport: viewportSize,
          current: viewRef.current.scale,
        }),
        topAnchored: topAnchoredView,
      }),
    );
  }, [
    flight,
    flightRects,
    panZoomCanvas.height,
    panZoomCanvas.width,
    pendingHighlightFrame,
    topAnchoredView,
    unfoldOrbitCloudsHolding,
    viewportSize,
  ]);

  /**
   * The view the next `set_star_map_view` builds on. Written by each command
   * as well as after every render: an Agent can send two in one tick, and
   * the second must compose with the first rather than rebuild from the
   * render the first has already changed.
   */
  const agentViewBaseRef = useRef({ preferences, filterSelection });
  useEffect(() => {
    agentViewBaseRef.current = { preferences, filterSelection };
  }, [filterSelection, preferences]);

  /** The View menu and the chip strip, driven by `set_star_map_view`. */
  const setViewForAgent = useCallback(
    (changes: SetStarMapViewToolArgs): StarMapSetViewResponse => {
      const { preferences, filterSelection } = agentViewBaseRef.current;
      const nextPreferences: StarMapViewPreferences = {
        ...preferences,
        ...(changes.layout ? { layout: changes.layout } : {}),
        ...(changes.hideOfflineInstances !== undefined
          ? { hideOfflineInstances: changes.hideOfflineInstances }
          : {}),
      };
      if (
        nextPreferences.layout !== preferences.layout
        || nextPreferences.hideOfflineInstances
          !== preferences.hideOfflineInstances
      ) {
        applyPreferences(nextPreferences);
      }
      const nextFilters: StarMapFilterSelection = changes.clearFilters
        ? {}
        : { ...filterSelection };
      for (const [key, state] of Object.entries(changes.filters ?? {})) {
        const chip = key as StarMapFilterKey;
        if (state === "neutral") delete nextFilters[chip];
        else nextFilters[chip] = state;
      }
      if (changes.clearFilters || changes.filters) {
        setFilterSelection(nextFilters);
        if (changes.clearFilters) setReactionFilter(undefined);
        writeStoredFilterSelection(nextFilters);
      }
      agentViewBaseRef.current = {
        preferences: nextPreferences,
        filterSelection: nextFilters,
      };
      return {
        ok: true,
        data: {
          layout: nextPreferences.layout,
          filters: describeActiveFilters(nextFilters),
          hideOfflineInstances: nextPreferences.hideOfflineInstances,
        },
      };
    },
    [applyPreferences],
  );

  useEffect(() => () => {
    pendingAgentFlightRef.current?.settle(
      agentCommandFailure(
        "star_map_not_open",
        "The Star Map closed before the thread loaded.",
      ),
    );
    pendingHighlightRef.current?.settle(
      agentCommandFailure(
        "star_map_not_open",
        "The Star Map closed before those threads loaded.",
      ),
    );
  }, []);

  useStarMapCommands({
    desktopApi: props.desktopApi,
    onFlyTo: flyForAgent,
    onHighlight: highlightForAgent,
    onSetView: setViewForAgent,
  });

  /**
   * Canvas scale for the overlays drawn inside the transform. Every lens
   * scales now, lanes included, so the live value always applies.
   */
  const overlayScale = view.scale > 0 ? view.scale : 1;

  /**
   * A press on empty space that ends without travelling is a click, and a
   * click on nothing clears the selection. The slop is what separates it
   * from a pan the operator started and thought better of.
   */
  const watchForCanvasClick = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const startX = event.clientX;
      const startY = event.clientY;
      const stop = (pointerEvent: globalThis.PointerEvent) => {
        window.removeEventListener("pointerup", stop);
        window.removeEventListener("pointercancel", stop);
        const travelled = Math.hypot(
          pointerEvent.clientX - startX,
          pointerEvent.clientY - startY,
        );
        if (travelled <= CANVAS_CLICK_SLOP_PX) {
          setSelection(new Set());
          // The Agent's ring goes with it: "never mind, not those".
          setHighlightedThreadKeys(new Set());
        }
      };
      window.addEventListener("pointerup", stop);
      window.addEventListener("pointercancel", stop);
    },
    [],
  );

  /**
   * Shift-drag draws a marquee; a plain drag still pans. Both are
   * click-drag on empty space, so one of them had to take a modifier, and
   * panning is the far more frequent gesture. Cmd/Ctrl-drag runs the same
   * sweep in `add` mode, so a selection can be built out of several.
   */
  const startMarquee = useCallback(
    (
      event: ReactPointerEvent<HTMLDivElement>,
      mode: "replace" | "add",
    ) => {
      const canvas = canvasRef.current;
      if (!canvas || event.button !== 0) return false;
      const rect = canvas.getBoundingClientRect();
      const scale = view.scale > 0 ? view.scale : 1;
      const toCanvas = (clientX: number, clientY: number) => ({
        x: (clientX - rect.left) / scale,
        y: (clientY - rect.top) / scale,
      });
      const origin = toCanvas(event.clientX, event.clientY);
      event.preventDefault();

      const move = (pointerEvent: globalThis.PointerEvent) => {
        setMarquee(
          marqueeRect(origin, toCanvas(pointerEvent.clientX, pointerEvent.clientY)),
        );
      };
      const stop = (pointerEvent: globalThis.PointerEvent) => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", stop);
        window.removeEventListener("pointercancel", stop);
        const box = marqueeRect(
          origin,
          toCanvas(pointerEvent.clientX, pointerEvent.clientY),
        );
        setSelection((current) => {
          const hits = mode === "add" ? new Set(current) : new Set<string>();
          // The lens's own geometry, not `cardRects`: that map is built
          // from instance bodies and is empty in Projects, so a sweep
          // there hit nothing and — in `replace` mode — wiped whatever
          // the cloud pills had selected. Outside Projects `flightRects`
          // IS `cardRects`, so nothing else moves.
          for (const [key, cardRect] of flightRects) {
            if (rectIntersects(cardRect, box)) hits.add(key);
          }
          return hits;
        });
        setMarquee(undefined);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", stop);
      window.addEventListener("pointercancel", stop);
      return true;
    },
    [flightRects, view.scale],
  );

  /**
   * Card shells by key. Read from the DOM rather than a selector string:
   * keys contain `:` and `::`, and escaping them for an attribute selector
   * is the kind of detail that silently matches nothing.
   */
  const shellsByKey = useCallback((): Map<string, HTMLElement> => {
    const shells = new Map<string, HTMLElement>();
    for (const node of document.querySelectorAll("[data-card-key]")) {
      if (!(node instanceof HTMLElement)) continue;
      const key = node.dataset.cardKey;
      if (key) shells.set(key, node);
    }
    return shells;
  }, []);

  /**
   * Carry the rest of the selection along with the card under the pointer.
   * The DOM is written directly, the same way the dragged card moves
   * itself — a React state update per frame across N cards is exactly the
   * cost this surface cannot pay mid-drag.
   */
  const moveSelectionBy = useCallback(
    (draggedKey: string, delta: { dx: number; dy: number }) => {
      if (!selection.has(draggedKey)) return;
      const shells = shellsByKey();
      for (const key of selection) {
        if (key === draggedKey) continue;
        const shell = shells.get(key);
        if (!shell) continue;
        const origin = shell.dataset.dragOriginLeft
          ? {
              left: Number(shell.dataset.dragOriginLeft),
              top: Number(shell.dataset.dragOriginTop),
            }
          : {
              left: Number.parseFloat(shell.style.left),
              top: Number.parseFloat(shell.style.top),
            };
        shell.dataset.dragOriginLeft = String(origin.left);
        shell.dataset.dragOriginTop = String(origin.top);
        shell.style.left = `${origin.left + delta.dx}px`;
        shell.style.top = `${origin.top + delta.dy}px`;
      }
    },
    [selection, shellsByKey],
  );

  /** Modifier-click on a card: in if it was out, out if it was in. */
  const toggleSelected = useCallback((key: string) => {
    setSelection((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);

  /**
   * Select every card in the list, or clear them if they are all already
   * selected. Takes keys rather than a cloud because the two lenses scope
   * cards differently: an instance's cloud is all one instance's cards,
   * while a project pools cards from every machine in the federation.
   *
   * Which keys a caller passes is the caller's business — both pills
   * below pass their cloud's VISIBLE cards, for the reason on
   * `toggleClusterSelection`.
   */
  const toggleCardKeySelection = useCallback((keys: readonly string[]) => {
    if (keys.length === 0) return;
    setSelection((current) => {
      const allSelected = keys.every((key) => current.has(key));
      const next = new Set(current);
      for (const key of keys) {
        if (allSelected) next.delete(key);
        else next.add(key);
      }
      return next;
    });
  }, []);

  /**
   * A cloud's label pill selects its visible cards as one group, so the
   * existing group drag moves the whole cloud. Only visible cards join —
   * a hidden card has no shell to move, and a selection entry that cannot
   * be seen would surface as a card teleporting on some later expand.
   */
  const toggleClusterSelection = useCallback(
    (instanceId: string, cluster: StarMapClusterPlacement) => {
      toggleCardKeySelection(
        cluster.threads
          .slice(0, cluster.visibleCount)
          .map(
            (thread) =>
              `${instanceId}::${buildThreadIdentityKey(thread.source, thread.id)}`,
          ),
      );
    },
    [toggleCardKeySelection],
  );

  const commitSelectionMove = useCallback(
    (draggedKey: string, delta: { dx: number; dy: number }) => {
      if (!selection.has(draggedKey)) return;
      const shells = shellsByKey();
      for (const key of selection) {
        if (key === draggedKey) continue;
        const shell = shells.get(key);
        // No shell means the card is not on the map right now — filtered
        // out, or on an instance that dropped. It keeps its place in the
        // selection, because an instance that flaps for twenty seconds
        // should not silently cost the operator every card it owns; but a
        // card that is not there does not move, because the offset would
        // land invisibly and only surface later.
        if (!shell) continue;
        delete shell.dataset.dragOriginLeft;
        delete shell.dataset.dragOriginTop;
        const separator = key.indexOf("::");
        if (separator < 0) continue;
        const instanceId = key.slice(0, separator);
        const threadKey = key.slice(separator + 2);
        const row = arrangementThreadKey(threadKey);
        const current = arrangement.offsetFor(instanceId, row);
        // A passenger placed for the first time by this group move needs
        // the same cloud-centre anchoring a directly-dragged card gets:
        // its stored offset will be read against the cloud centre, so its
        // scatter position has to be folded in before the delta.
        const anchor =
          current === undefined
            ? clusterAnchorFor(instanceId, threadKey)
            : undefined;
        const base = current
          ?? (anchor
            ? {
                dx: anchor.slot.dx - anchor.center.x,
                dy: anchor.slot.dy - anchor.center.y,
              }
            : { dx: 0, dy: 0 });
        arrangement.setCardPosition(instanceId, row, {
          dx: base.dx + delta.dx,
          dy: base.dy + delta.dy,
        });
      }
    },
    [arrangement, arrangementThreadKey, clusterAnchorFor, selection, shellsByKey],
  );

  /**
   * Snap one dragged card against every other card the lens is drawing.
   *
   * Reads `flightRects`, which is the lens's own card geometry, so the
   * Instances and Projects lenses share this instead of each growing a
   * copy that can disagree about which edge a slot hangs from. Runs only
   * while a card is under the pointer: building the target list per render
   * cost a pass over every rect per card, so a map of n cards paid O(n^2)
   * with nothing being dragged at all.
   */
  const snapCardAt = useCallback(
    (params: {
      selfKey: string;
      origin: { x: number; y: number };
      baseSlot: StarMapCardSlot;
      cardWidth: number;
      height: number;
      offset: { dx: number; dy: number };
    }) => {
      const { offset, selfKey } = params;
      const unchanged = { dx: offset.dx, dy: offset.dy, guides: [] };
      if (!flightRects.has(selfKey)) return unchanged;
      // A card carrying a selection must not snap to the rest of it.
      // Those cards travel rigidly with this one, so their relative
      // offset never changes and every "alignment" against them is a
      // false latch at whatever spacing the group already had.
      const passengers = selection.has(selfKey) ? selection : undefined;
      const targets: SnapTarget[] = [];
      for (const [key, rect] of flightRects) {
        if (key === selfKey || passengers?.has(key)) continue;
        targets.push({ type: "thread-card", rect });
      }
      if (targets.length === 0) return unchanged;
      const scale = view.scale > 0 ? view.scale : 1;
      const snap = resolveSnap({
        moving: {
          type: "thread-card",
          rect: {
            x:
              params.origin.x
              + params.baseSlot.dx
              + offset.dx
              - params.cardWidth / 2,
            y: params.origin.y + params.baseSlot.dy + offset.dy,
            width: params.cardWidth,
            height: params.height,
          },
        },
        targets,
        spec: {
          targetTypes: THREAD_SNAP_TARGET_TYPES,
          proximity: SNAP_PROXIMITY_PX / scale,
          spacingGaps: [STAR_MAP_CARD_GAP],
        },
        threshold: SNAP_THRESHOLD_PX / scale,
      });
      return {
        dx: offset.dx + snap.dx,
        dy: offset.dy + snap.dy,
        guides: snap.guides,
      };
    },
    [flightRects, selection, view.scale],
  );

  /**
   * Build the snap for one card. Threshold is screen-space so the pull
   * feels the same at every zoom, then converted into the canvas units the
   * geometry works in — the same reasoning as the drag threshold.
   */
  const snapFor = useCallback(
    (
      instanceId: string,
      threadKey: string,
      cardWidth: number,
      // Cards outside the thread stack (the load card) know their own slot
      // and height; the lane lookup below cannot find them.
      override?: { baseSlot: StarMapCardSlot; height: number },
    ) => {
      const selfKey = `${instanceId}::${threadKey}`;
      // Everything below runs INSIDE the returned closure, which only runs
      // while a card is actually being dragged. Doing it here instead cost
      // a full pass over every card's rect — plus a thread-key rebuild per
      // lane entry — once per card per render, so a map of n cards paid
      // O(n^2) on every snapshot while nothing was being dragged at all.
      return (offset: { dx: number; dy: number }) => {
        const body = bodies.find((entry) => entry.instanceId === instanceId);
        const lane = lanes.get(instanceId);
        const index =
          lane?.threads.findIndex(
            (thread) =>
              buildThreadIdentityKey(thread.source, thread.id) === threadKey,
          ) ?? -1;
        const baseSlot =
          override?.baseSlot ?? (index >= 0 ? body?.slots[index] : undefined);
        if (!body || !baseSlot) {
          return { dx: offset.dx, dy: offset.dy, guides: [] };
        }
        // See the note in `cardRects`: unmeasured cards report 0, not
        // undefined.
        const height =
          override?.height
          ?? (lane?.heights[index] || STAR_MAP_ESTIMATED_CARD_HEIGHT);
        return snapCardAt({
          selfKey,
          // Cards are centred on their slot (marginLeft is -width/2), so
          // the rect's left edge sits half a card back.
          origin: { x: body.x, y: body.y },
          baseSlot,
          cardWidth,
          height,
          offset,
        });
      };
    },
    [bodies, lanes, snapCardAt],
  );

  /**
   * Drag for one card in the Projects lens.
   *
   * Same gesture the Instances lens has — the operator was reading a
   * project's cloud and could not move anything in it — and the same
   * rules: the detent is one region for the whole cloud, the drop is
   * re-expressed from the cloud's centre so it survives a re-fit, and a
   * selection travels with the card under the pointer.
   *
   * Gated on the durable instance id like the Instances lens: the row is
   * still keyed by the instance that OWNS the thread, and a write under a
   * placeholder id would sync to a machine that does not exist.
   */
  const projectDragFor = useCallback(
    (cardKey: string): StarMapCardDrag | undefined => {
      const seat = projectSeats.get(cardKey);
      if (!seat || !health?.instanceId) return undefined;
      const offset = projectOffsets.get(cardKey);
      const baseSlot = projectBaseSlot(seat, offset);
      return {
        detentRadius: seat.detentRadius,
        scale: view.scale,
        snap: (proposed) =>
          snapCardAt({
            selfKey: cardKey,
            origin: seat.placement,
            baseSlot,
            cardWidth: ORBIT_CARD_WIDTH,
            height:
              cardHeights.get(seat.threadKey)
              || STAR_MAP_ESTIMATED_CARD_HEIGHT,
            offset: proposed,
          }),
        onGuidesChange: setActiveGuides,
        onGroupDelta: (delta) => moveSelectionBy(cardKey, delta),
        onGroupCommit: (delta) => commitSelectionMove(cardKey, delta),
        onCommitOffset: (dropped) => {
          arrangement.setCardPosition(
            seat.instanceId,
            starMapProjectArrangementKey(seat.threadKey),
            // First placement: the drag ran against the seat, so
            // re-express the result from the cloud centre before it
            // persists — otherwise the next re-fit moves the card.
            offset
              ? dropped
              : {
                  dx: seat.slot.dx + dropped.dx - seat.center.x,
                  dy: seat.slot.dy + dropped.dy - seat.center.y,
                },
          );
        },
      };
    },
    [
      arrangement,
      cardHeights,
      commitSelectionMove,
      health?.instanceId,
      moveSelectionBy,
      projectOffsets,
      projectSeats,
      snapCardAt,
      view.scale,
    ],
  );

  const resolveChatCardRect = useCallback(
    (
      cardKey: string,
      next: ChatCardRect,
      kind: "move" | "resize",
    ): { rect: ChatCardRect; guides: AlignmentGuide[] } => {
      const card = chatCards.cards.find((entry) => entry.key === cardKey);
      if (!card) return { rect: next, guides: [] };
      const movingGroup = chatCardGroupRect(next, {
        contextOpen: card.contextOpen,
        terminalOpen: card.terminalOpen,
        terminalHeight: card.terminalHeight,
      });
      const moving: SnapTarget = {
        type: "chat-card",
        rect: {
          x: movingGroup.left,
          y: movingGroup.top,
          width: movingGroup.width,
          height: movingGroup.height,
        },
      };
      const targets: SnapTarget[] = [];
      for (const other of chatCards.cards) {
        if (other.key === cardKey) continue;
        const group = chatCardGroupRect(other.rect, {
          contextOpen: other.contextOpen,
          terminalOpen: other.terminalOpen,
          terminalHeight: other.terminalHeight,
        });
        targets.push({
          type: "chat-card",
          rect: {
            x: group.left,
            y: group.top,
            width: group.width,
            height: group.height,
          },
        });
      }
      const scale = view.scale > 0 ? view.scale : 1;
      const threshold = SNAP_THRESHOLD_PX / scale;
      const spec = {
        targetTypes: CHAT_SNAP_TARGET_TYPES,
        proximity: SNAP_PROXIMITY_PX / scale,
        spacingGaps: [STAR_MAP_CARD_GAP],
      };
      if (kind === "resize") {
        const snap = resolveResizeSnap({ moving, targets, spec, threshold });
        return {
          rect: resizeChatCardRect({
            rect: next,
            deltaX: snap.dw,
            deltaY: snap.dh,
            viewport: panZoomCanvas,
          }),
          guides: snap.guides,
        };
      }
      const snap = resolveSnap({
        moving,
        targets,
        spec,
        threshold,
      });
      return {
        rect: {
          ...next,
          left: next.left + snap.dx,
          top: next.top + snap.dy,
        },
        guides: snap.guides,
      };
    },
    [chatCards.cards, panZoomCanvas, view.scale],
  );

  const commitChatCardRect = useCallback(
    (cardKey: string, rect: ChatCardRect) => {
      const card = chatCards.cards.find((entry) => entry.key === cardKey);
      if (!card) return;
      const source = flightRects.get(cardKey);
      if (source) {
        const body = bodies.find(
          (candidate) => candidate.instanceId === card.ownerInstanceId,
        );
        chatCards.commitRect(cardKey, rect, {
          anchor: {
            kind: "thread",
            instanceId: card.ownerInstanceId,
            threadKey: card.threadKey,
          },
          point: { x: source.x, y: source.y },
          instancePoint: body ? { x: body.x, y: body.y } : undefined,
        });
        return;
      }
      const body = bodies.find(
        (candidate) => candidate.instanceId === card.ownerInstanceId,
      );
      chatCards.commitRect(
        cardKey,
        rect,
        body
          ? {
              anchor: {
                kind: "instance",
                instanceId: card.ownerInstanceId,
              },
              point: { x: body.x, y: body.y },
            }
          : undefined,
      );
    },
    [bodies, chatCards, flightRects],
  );

  /**
   * A line from each open chat card to the thread card it belongs to.
   *
   * Opening beside the source does most of the work, but a card can be
   * dragged anywhere in the galaxy afterwards — and five open chats with
   * no visible owner is the thing to avoid. Drawn inside the canvas, so
   * it pans and zooms with both of its endpoints for free.
   *
   * A chat card whose thread has no card on the map (filtered out,
   * folded into a cloud's overflow, or below the overview zoom where no
   * lens draws cards at all) simply gets no tether: a line to nowhere is
   * worse than no line.
   *
   * Read through `flightRects`, so the line is drawn in whichever lens is
   * showing — the Projects lens places its cards in canvas coordinates
   * like any other, and its clouds are exactly where an untethered chat
   * card is hardest to account for.
   *
   * The arc runs to the thread card's centre but is painted UNDER the
   * clouds (`.star-map__tethers` z-index), so the stretch across the card
   * — and across any other card or menu in its way — is hidden. A dot at
   * each end marks where the line clears its own card, so the pairing
   * reads edge-to-edge rather than centre-to-centre. See
   * `tetherExitPoint`.
   */
  const chatTethers = useMemo(() => {
    // `flightRects` holds every card's rect whether or not this zoom
    // paints it, so the overview — which draws no thread cards in either
    // radial lens — has to be excluded here rather than discovered as a
    // line into empty sky.
    if (chatCards.cards.length === 0 || overview) return [];
    return chatCards.cards.flatMap((card) => {
      const source = flightRects.get(card.key);
      if (!source) return [];
      const target = {
        x: source.x + source.width / 2,
        y: source.y + source.height / 2,
      };
      const from = chatCardEdgeToward(card.rect, target);
      const midX = (from.x + target.x) / 2;
      const midY = (from.y + target.y) / 2;
      // A shallow arc, so the tether reads as part of the same sky as the
      // instance links rather than as a UI connector.
      const lift = 0.12;
      const control = {
        x: midX + (target.y - from.y) * lift,
        y: midY - (target.x - from.x) * lift,
      };
      const margin = TETHER_ANCHOR_RADIUS + 1;
      const threadAnchor = tetherExitPoint({
        from,
        control,
        to: target,
        rect: {
          left: source.x,
          top: source.y,
          width: source.width,
          height: source.height,
        },
        margin,
      });
      // The same walk from the other end. A quadratic reversed is the
      // same curve with the same control point, so swapping the
      // endpoints traces this arc backwards from the chat card and finds
      // where it clears ITS border — no second algorithm, and the two
      // dots sit the same distance clear of their own card.
      const chatAnchor = tetherExitPoint({
        from: target,
        control,
        to: from,
        rect: card.rect,
        margin,
      });
      return [
        {
          key: card.key,
          path:
            `M ${from.x.toFixed(2)} ${from.y.toFixed(2)}`
            + ` Q ${control.x.toFixed(2)} ${control.y.toFixed(2)}`
            + ` ${target.x.toFixed(2)} ${target.y.toFixed(2)}`,
          anchors: [chatAnchor, threadAnchor].filter(
            (point): point is { x: number; y: number } => point !== undefined,
          ),
        },
      ];
    });
  }, [chatCards.cards, flightRects, overview]);

  const chatTetherPaths =
    chatTethers.length > 0 ? (
      <svg
        className="star-map__tethers"
        width={panZoomCanvas.width || viewportSize.width}
        height={panZoomCanvas.height || viewportSize.height}
        aria-hidden="true"
      >
        {chatTethers.map((tether) => (
          <g key={tether.key}>
            <path className="star-map__tether" d={tether.path} />
            {tether.anchors.map((point, index) => (
              <circle
                key={index}
                className="star-map__tether-anchor"
                cx={point.x.toFixed(2)}
                cy={point.y.toFixed(2)}
                r={TETHER_ANCHOR_RADIUS}
              />
            ))}
          </g>
        ))}
      </svg>
    ) : null;

  /**
   * A card dropped inside another cloud joins it, where "joining" is a
   * thing the data can actually express — see `resolveCloudDrop`. Only
   * parent/child membership moves: a project cloud groups on the thread's
   * workspace, and a drag does not get to relink that.
   *
   * The hand-placed offset is cleared on the way, because it was measured
   * from the OLD cloud's centre; keeping it would fling the card back out
   * of the cloud it was just dropped into.
   */
  const applyCloudDrop = useCallback(
    (params: {
      instanceId: string;
      thread: NavigationThreadSummary;
      point: { x: number; y: number };
    }): boolean => {
      const cloud = clusterClouds?.get(params.instanceId);
      if (!cloud || !desktopApi?.setThreadParent) return false;
      const drop = resolveCloudDrop({
        clusters: cloud.clusters,
        point: params.point,
        thread: params.thread,
      });
      if (drop.kind === "none") return false;
      const request = cloudDropParentRequest(params.thread, drop);
      if (!request) return false;

      const threadKey = buildThreadIdentityKey(
        params.thread.source,
        params.thread.id,
      );
      arrangement.setCardPosition(params.instanceId, threadKey, null);
      // The target cloud is about to gain or lose a card, so it re-fits
      // its rings around the newcomer rather than wearing the radius the
      // old membership needed. Every other cloud keeps its layout.
      cloudMemory.current.set(
        params.instanceId,
        refitCluster(
          cloudMemory.current.get(params.instanceId) ?? emptyCloudMemory(),
          drop.clusterKey,
        ),
      );
      void desktopApi
        .setThreadParent(request)
        .then(() => refreshOwner(params.instanceId))
        .catch((error: unknown) => {
          setCardError(
            error instanceof Error
              ? error.message
              : "Could not regroup that thread.",
          );
        });
      return true;
    },
    [arrangement, clusterClouds, desktopApi, refreshOwner],
  );

  const renderCloud = (position: {
    instanceId: string;
    x: number;
    y: number;
    slots: StarMapCardSlot[];
    cardWidth: number;
    /** Set when this instance shows a load card; never a thread slot. */
    loadSlot?: StarMapCardSlot;
    /** Orbit lens: project clouds with outlines, pills and overflow chips. */
    clusters?: StarMapClusterPlacement[];
    /** Cluster index per flat card, aligned with `slots`. */
    clusterIndexByCard?: number[];
  }) => {
    const lane = lanes.get(position.instanceId);
    const threads = lane?.threads ?? [];
    const heights = lane?.heights ?? [];
    const visible = threads.slice(0, lane?.count ?? 0);
    // Thread slots never account for the load card, so its presence cannot
    // move a thread — hand-placed or otherwise.
    const loadSlot = position.loadSlot;
    const loadCardKey = `${position.instanceId}::${STAR_MAP_LOAD_CARD_POSITION_KEY}`;
    const slots = position.slots;
    // One region for the whole cloud, sized to the slots this lens drew,
    // so every card in it can reach every other card's position. The load
    // card's slot joins the measurement without joining the thread stack.
    const detentRadius = cloudDetentRadius(
      loadSlot ? [...position.slots, loadSlot] : position.slots,
    );
    const overflow = threads.length - visible.length;
    // Placement is resolved before the JSX rather than inside it because
    // the entrance has to know which cards the window actually contains,
    // and that question needs the very anchor each card renders at.
    const drawn = overview && position.clusters ? [] : visible;
    const placements = drawn.map((thread, index) => {
      const threadKey = buildThreadIdentityKey(thread.source, thread.id);
      const storedOffset = arrangement.offsetFor(
        position.instanceId,
        threadKey,
      );
      const cardCluster =
        position.clusterIndexByCard !== undefined
          ? position.clusters?.[position.clusterIndexByCard[index]]
          : undefined;
      // A placed card anchors to its cloud's centre instead of its
      // scatter slot: cloudmates arriving or archiving away reflow the
      // scatter, and an offset over a moving slot made every arranged
      // card jump. See `clusterAnchorFor`.
      const anchored = cardCluster !== undefined && storedOffset !== undefined;
      return {
        thread,
        threadKey,
        storedOffset,
        anchored,
        cardCluster,
        // The scatter slot, kept alongside the anchor: a first drop has to
        // re-express its result from the cloud centre, and by then the
        // anchor is that centre.
        slot: slots[index],
        anchorSlot: anchored
          ? { dx: cardCluster.center.x, dy: cardCluster.center.y }
          : slots[index],
      };
    });
    // Reads committed view state, not the live ref a pan writes: a card
    // mounting mid-gesture can be grouped against a view one frame stale,
    // and the worst that costs is one card in the wrong beat of a 500ms
    // entrance. Reading the ref would make render impure for no gain.
    //
    // KNOWN LIMIT, deliberately not papered over here: this deal is not
    // frozen once a card's entrance has begun. `view` and `slots` both
    // move inside the 500ms window — the placement effect above re-runs on
    // every canvas resize during a load — so a card can be re-dealt from
    // one beat to a later one while it is mid-fade. `star-map-rise` fills
    // `backwards`, which makes a raised delay the animation's BEFORE
    // phase: measured in Chromium with the clock pinned 100ms into the
    // 200ms fade, `animation-delay: 0` computes to opacity 0.5 and 300ms
    // computes to opacity 0. The card blanks and fades again.
    //
    // Freezing each card's delay at its first paint does NOT fix this, and
    // was tried: the map places its own view across renders that land
    // after that paint, so the frozen value is the pre-placement one, in
    // which every card reads as off-screen and the whole cloud flattens
    // back to a single switch-on. A real fix has to decide when the
    // entrance may start relative to the map settling its view — either
    // gate the entrance on a settled view, or stagger by mounting the
    // groups rather than by delaying them. Both are their own change.
    const riseDelays = cardRiseDelays(
      placements.map((placement) =>
        isPointInView({
          point: {
            x:
              position.x
              + placement.anchorSlot.dx
              + (placement.storedOffset?.dx ?? 0),
            y:
              position.y
              + placement.anchorSlot.dy
              + (placement.storedOffset?.dy ?? 0),
          },
          view,
          viewport: viewportSize,
        }),
      ),
    );
    return (
      <div
        key={`cloud:${position.instanceId}`}
        className={`star-map__cloud${
          remote.staleInstanceIds.has(position.instanceId)
            ? " star-map__cloud--stale"
            : ""
        }`}
        style={{ left: position.x, top: position.y }}
      >
        {visible.length > 0 && !orbitMode ? (
          <span
            className="star-map__cloud-halo"
            aria-hidden="true"
            style={{
              width: position.cardWidth + 56,
              height:
                (slots[slots.length - 1]?.dy ?? 0)
                + (heights[visible.length - 1] ?? 0)
                + 40,
            }}
          />
        ) : null}
        {/* Nebula smudges paint under the cards: same layer, earlier in
            DOM. Sized past the card extent so the glow falls off around
            the cloud instead of stopping at it. */}
        {position.clusters?.map((cluster) =>
          cluster.chromeless ? null : (
            <span
              key={`cluster-halo:${cluster.key}`}
              className="star-map__cluster-halo"
              aria-hidden="true"
              style={{
                left: cluster.center.x,
                top: cluster.center.y,
                width: cluster.extent.rx * 2.6,
                height: cluster.extent.ry * 2.7,
              }}
            />
          ),
        )}
        {loadSlot ? (
          <StarMapLoadCard
            key={`load:${position.instanceId}`}
            instanceId={position.instanceId}
            instanceLabel={instanceEntry(position.instanceId).label}
            load={instanceLoads.get(position.instanceId)}
            baseSlot={loadSlot}
            // In orbit's overview the whole position scales — offset
            // included, or a hand-placed card would sit at
            // scaledBase + rawOffset, drifting out of the group whose
            // geometry just grew around it. Display-only: drags are
            // disabled below, so a scaled offset is never committed.
            offset={(() => {
              const stored = arrangement.offsetFor(
                position.instanceId,
                STAR_MAP_LOAD_CARD_POSITION_KEY,
              );
              return stored && orbitMode && overview
                ? {
                    dx: stored.dx * chromeScale,
                    dy: stored.dy * chromeScale,
                  }
                : stored;
            })()}
            width={position.cardWidth}
            centered={orbitMode}
            // Orbit-gated: lanes shares this render path and zooms through
            // the same clamp, but nothing else in a lane scales — a card
            // counter-scaling alone there ballooned over its own column.
            scale={orbitMode && overview ? chromeScale : 1}
            stackIndex={STAR_MAP_LOAD_CARD_Z}
            sharedWith={sharedMachineLabels.get(position.instanceId)}
            cardKey={loadCardKey}
            selected={selection.has(loadCardKey)}
            onToggleSelect={() => toggleSelected(loadCardKey)}
            drag={
              // No dragging while the card is counter-scaled: a commit in
              // that state stores an offset measured against the scaled
              // base, which re-reads as a different position at zoom 1 —
              // the card would jump when the operator came back in. The
              // overview is for orientation, not arranging.
              health?.instanceId && !(orbitMode && overview)
                ? {
                    detentRadius,
                    scale: view.scale,
                    snap: snapFor(
                      position.instanceId,
                      STAR_MAP_LOAD_CARD_POSITION_KEY,
                      position.cardWidth,
                      {
                        baseSlot: loadSlot,
                        height: STAR_MAP_LOAD_CARD_HEIGHT,
                      },
                    ),
                    onGuidesChange: setActiveGuides,
                    onGroupDelta: (delta) => moveSelectionBy(loadCardKey, delta),
                    onGroupCommit: (delta) =>
                      commitSelectionMove(loadCardKey, delta),
                    onCommitOffset: (offset) =>
                      arrangement.setCardPosition(
                        position.instanceId,
                        STAR_MAP_LOAD_CARD_POSITION_KEY,
                        offset,
                      ),
                  }
                : undefined
            }
            onDismiss={() => toggleLoadCard(position.instanceId)}
          />
        ) : null}
        {placements.map((placement, index) => {
          const {
            anchored,
            anchorSlot,
            cardCluster,
            slot,
            storedOffset,
            thread,
            threadKey,
          } = placement;
          return (
            <StarMapThreadCard
              key={threadKey}
              thread={thread}
              sessionKeys={
                position.instanceId === localInstanceId
                  ? props.sessionKeys
                  : undefined
              }
              hasUnsentDraft={draftThreadKeys?.[threadKey] === true}
              // Scattered beats over the cards in view, not a sweep over
              // every card that exists. See `cardRiseDelays`.
              riseDelayMs={riseDelays[index]}
              entering={enteringThreadKeys.has(threadKey)}
              located={locatedThreadKey === threadKey}
              highlighted={highlightedThreadKeys.has(threadKey)}
              instanceIcon={celestialIcons.iconFor(
                position.instanceId === localInstanceId
                  ? undefined
                  : position.instanceId,
              )}
              baseSlot={anchorSlot}
              offset={storedOffset}
              width={position.cardWidth}
              // Cloud slots hang cards from the top like lanes; only the
              // ring fallback (which renders no cards) centred on its slot.
              centered={orbitMode && !position.clusters}
              // Clamped so a deep cloud can never reach the layers above
              // the stack (chrome, hover raise, load card).
              stackIndex={Math.min(index, STAR_MAP_CARD_MAX_Z)}
              cardKey={`${position.instanceId}::${threadKey}`}
              selected={selection.has(`${position.instanceId}::${threadKey}`)}
              chatting={chattingThreadKeys.has(
                starMapWorkspaceCardKey({
                  instanceId: position.instanceId,
                  threadKey,
                }),
              )}
              onToggleSelect={() =>
                toggleSelected(`${position.instanceId}::${threadKey}`)
              }
              // Cards keep their full chip anatomy inside a cloud — the
              // cloud label groups them, it does not replace what they say.
              cardFields={preferences.cardFields}
              menuActions={cardMenuActions(thread, position.instanceId)}
              drag={
                // Drags persist + sync only once the durable instance id is
                // known; before that, cards stay in their default slots.
                health?.instanceId
                  ? {
                      detentRadius,
                      // Every lens zooms now, lanes included, so the live
                      // scale always applies.
                      scale: view.scale,
                      snap: snapFor(
                        position.instanceId,
                        threadKey,
                        position.cardWidth,
                        // Anchored cards drag from the cloud centre, which
                        // the lane-slot lookup inside snapFor cannot know.
                        anchored
                          ? {
                              baseSlot: anchorSlot,
                              height:
                                heights[index]
                                ?? STAR_MAP_ESTIMATED_CARD_HEIGHT,
                            }
                          : undefined,
                      ),
                      onGuidesChange: setActiveGuides,
                      onGroupDelta: (delta) =>
                        moveSelectionBy(
                          `${position.instanceId}::${threadKey}`,
                          delta,
                        ),
                      onGroupCommit: (delta) =>
                        commitSelectionMove(
                          `${position.instanceId}::${threadKey}`,
                          delta,
                        ),
                      onCommitOffset: (offset) => {
                        // Where the card actually landed, body-relative
                        // and by its centre — a drop is about the middle
                        // of the card, not its top-left corner.
                        if (
                          cardCluster
                          && applyCloudDrop({
                            instanceId: position.instanceId,
                            point: {
                              x: anchorSlot.dx + offset.dx,
                              y:
                                anchorSlot.dy
                                + offset.dy
                                + (heights[index]
                                  ?? STAR_MAP_ESTIMATED_CARD_HEIGHT) / 2,
                            },
                            thread,
                          })
                        ) {
                          // Regrouped: the card belongs to another cloud
                          // now and `applyCloudDrop` already cleared the
                          // offset this would otherwise write back.
                          return;
                        }
                        arrangement.setCardPosition(
                          position.instanceId,
                          threadKey,
                          // First placement: the drag ran against the
                          // scatter slot, so re-express the result from
                          // the cloud centre before it persists.
                          cardCluster && !anchored
                            ? {
                                dx:
                                  slot.dx + offset.dx - cardCluster.center.x,
                                dy:
                                  slot.dy + offset.dy - cardCluster.center.y,
                              }
                            : offset,
                        );
                      },
                    }
                  : undefined
              }
              onOpen={openThread}
            />
          );
        })}
        {overflow > 0 && !orbitMode ? (
          <span
            className="star-map__cloud-overflow"
            style={{
              transform: `translate(-50%, ${
                (slots[slots.length - 1]?.dy ?? 0)
                + (heights[visible.length - 1] ?? 0)
                + 14
              }px)`,
            }}
          >
            +{overflow} more
          </span>
        ) : null}
        {position.clusters?.map((cluster) => {
          if (cluster.chromeless) return null;
          const clusterCardKeys = cluster.threads
            .slice(0, cluster.visibleCount)
            .map(
              (thread) =>
                `${position.instanceId}::${buildThreadIdentityKey(
                  thread.source,
                  thread.id,
                )}`,
            );
          const allSelected =
            clusterCardKeys.length > 0
            && clusterCardKeys.every((key) => selection.has(key));
          return (
            <button
              key={`cluster-label:${cluster.key}`}
              type="button"
              className={`star-map__cluster-label${
                cluster.isParentGroup
                  ? " star-map__cluster-label--parent"
                  : ""
              }${overview ? " star-map__cluster-label--overview" : ""}`}
              style={{
                left: cluster.labelSlot.dx,
                // In overview the label IS the cloud, so it sits on the
                // centre rather than above the cards it is captioning, and
                // counter-scales to stay readable as the canvas shrinks.
                top: overview ? cluster.center.y : cluster.labelSlot.dy,
                ...(overview
                  ? {
                      transform: `translate(-50%, -50%) scale(${chromeScale})`,
                    }
                  : {}),
              }}
              aria-pressed={allSelected}
              aria-label={
                cluster.isParentGroup
                  ? parentClusterSelectLabel({
                      label: cluster.label,
                      threadCount: cluster.threads.length,
                    })
                  : `Select the ${cluster.label} cards (${cluster.threads.length} threads)`
              }
              onClick={() =>
                toggleClusterSelection(position.instanceId, cluster)
              }
            >
              {/* A parent/child cloud is named after its parent THREAD,
                  not after a project, and wearing identical chrome it was
                  indistinguishable from one — an operator counting clouds
                  around an instance counted four thread groups as four
                  extra projects. The mark says which kind of thing the
                  name is. */}
              {cluster.isParentGroup ? (
                <span className="star-map__cluster-kind" aria-hidden="true">
                  ↳
                </span>
              ) : null}
              <span className="star-map__cluster-name">{cluster.label}</span>
              <span className="star-map__cluster-count">
                {cluster.totalCount ?? cluster.threads.length}
              </span>
            </button>
          );
        })}
        {position.clusters?.map((cluster) => {
          const projectKey = cluster.isParentGroup && cluster.threads[0]
            ? threadProjectKey(cluster.threads[0]) : cluster.key;
          const resourceId = starMapProjectResource(position.instanceId, projectKey);
          const resource = projectPages.state.resources.get(resourceId);
          const hasMore = Boolean(resource?.state.page?.nextCursor);
          const needsRestart = resource?.state.rebaselineRequired === true;
          const actionSlot = cluster.overflowSlot ?? (needsRestart
            ? { dx: cluster.labelSlot.dx, dy: cluster.labelSlot.dy + 28 } : undefined);
          if (!actionSlot || (!needsRestart && !hasMore && cluster.overflow === 0 && !cluster.expandable)) return null;
          return (
            <button
              key={`cluster-overflow:${cluster.key}`}
              type="button"
              className="star-map__cluster-overflow"
              style={{ left: actionSlot.dx, top: actionSlot.dy }}
              // `aria-disabled`, not `disabled`, per the house pattern in
              // `FederationTargetMenuSection` and `NewThreadButton`. What is
              // specific here is how SHORT the busy window is: a background
              // project refresh sets `loading` for 88ms, measured on a
              // Windows CI runner. Disabling a focused control blurs it, so
              // an operator holding this chip when a refresh landed was
              // dropped to `body` — their place in a sky of hundreds of
              // cards gone, for a state that was over before they could see
              // it. Keeping it focusable is the whole fix.
              aria-disabled={resource?.loading || undefined}
              aria-busy={resource?.loading || undefined}
              aria-label={needsRestart ? `Restart ${cluster.label} threads` : hasMore ? `Load more ${cluster.label} threads`
                : cluster.overflow > 0 ? `Show ${cluster.overflow} more ${cluster.label} threads` : `Show fewer ${cluster.label} threads`}
              onClick={() => {
                // `aria-disabled` does not stop a real click the way the
                // property did, so the refusal has to be here.
                if (resource?.loading) return;
                if (needsRestart) {
                  void projectPages.controller.restart(resourceId);
                } else if (hasMore) {
                  setExpandedClusters((current) => new Set([...current, `${position.instanceId}::${cluster.key}`]));
                  const first = resource?.state.page?.entries[0]?.row.ref;
                  if (first) projectPages.controller.setVisibleAnchor(resourceId, { kind: "thread", ref: first });
                  void projectPages.controller.loadMore(resourceId);
                } else toggleClusterExpanded(position.instanceId, cluster.key);
              }}
            >
              {resource?.loading ? "Loading…" : needsRestart ? "Restart threads" : hasMore ? "Load more"
                : cluster.overflow > 0 ? `+${cluster.overflow} more` : "Show fewer"}
            </button>
          );
        })}
      </div>
    );
  };

  const instanceEntry = (
    instanceId: string,
  ): { label: string; peer?: FederationPeerSummary } => {
    if (instanceId === localInstanceId) {
      return { label: displayLabelById.get(instanceId) ?? "This instance" };
    }
    const peer = peerById.get(instanceId);
    return {
      label: displayLabelById.get(instanceId) ?? peer?.label ?? instanceId,
      peer,
    };
  };

  return (
    <ThreadDependencyIndicatorsContext.Provider value={threadDependencyContext}>
    <ThreadPrWatchIndicatorsContext.Provider value={threadPrWatchContext}>
    <PullRequestMergeProvider desktopApi={desktopApi} showNotice={showUndoNotice}>
    <ThreadProvidersContext.Provider value={threadProviders}>
    <ThreadProviderCatalogsContext.Provider value={parentProviderCatalogs ?? starMapProviderCatalogs}>
    <div
      ref={layerRef}
      // `is-flying` mirrors the pointer pan's `is-panning` for keyboard
      // flight, so the window's glass title strip can brighten its edge
      // whenever the sky is moving under it, whichever hand moves it.
      className={heldCameraKeys.size > 0 ? "star-map is-flying" : "star-map"}
      role="region"
      aria-label="Star Map"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          // The ⌘K palette portals into this subtree, so its own Escape
          // bubbles here through the React tree. Closing a palette is not
          // also a request to drop the cards the operator gathered.
          if (jumpOpen) return;
          // A card's enterable PR card portals to document.body: it is in
          // this React tree but not in the map. Its Escape closes that
          // card only, and so does Escape on the chip whose card is open,
          // which is how the keyboard reaches it.
          if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
          if (event.target instanceof Element && event.target.closest("[data-pr-chip][aria-describedby]")) return;
          event.stopPropagation();
          // Escape unwinds the selection; with nothing left to drop it
          // deliberately does nothing. The map lives in its own OS window
          // now, and closing a whole window is the OS chrome's job — an
          // Escape that tears the window down would punish the reflexive
          // "dismiss the popover" tap.
          if (selection.size > 0) {
            setSelection(new Set());
          }
        }
      }}
    >
      <StarMapDiagnosticsListener
        desktopApi={props.desktopApi}
        intakeTarget={intakeTarget}
      />
      <div
        ref={viewportRef}
        className="star-map__viewport"
        onPointerDown={startCanvasPan}
      >
        <StarMapSky ref={skyRef} />
        <div
          ref={canvasRef}
          // Every lens is now a transformed canvas sized to its content —
          // lanes included, which is what makes a column longer than the
          // window reachable.
          className="star-map__canvas is-transformed"
          style={{
            width: panZoomCanvas.width,
            height: panZoomCanvas.height,
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
          }}
        >
        {projectsMode ? null : (
        <svg
          className="star-map__links"
          viewBox={
            orbitMode
              ? `0 0 ${orbit.canvasWidth} ${orbit.canvasHeight}`
              : `0 0 ${viewportSize.width} ${viewportSize.height}`
          }
          aria-hidden="true"
        >
          {(orbitMode
            ? orbit.links.map((link) => {
                const from = orbit.instances.find(
                  (instance) => instance.instanceId === link.fromInstanceId,
                );
                const to = orbit.instances.find(
                  (instance) => instance.instanceId === link.toInstanceId,
                );
                // Orbit links sweep in as spiral arms rather than running
                // straight. Links are emitted parent -> child, so the arm
                // starts at the CHILD body and falls into `from`, its
                // parent hub — not the other way round.
                return from && to
                  ? { ...link, d: galaxyArmPath(to, from) }
                  : undefined;
              })
            : laneLayout.links.map((link) => ({
                ...link,
                d: `M ${link.path.x1} ${link.path.y1} Q ${link.path.cx} ${link.path.cy} ${link.path.x2} ${link.path.y2}`,
              }))
          ).map((link) => {
            if (!link) return null;
            const state = linkState(
              link.toInstanceId === localInstanceId
                ? link.fromInstanceId
                : link.toInstanceId,
            );
            const healthy = state === "connected";
            const pending = state === "connecting" || state === "handshaking";
            const d = link.d;
            return (
              <g key={`${link.fromInstanceId}->${link.toInstanceId}`}>
                <path
                  className={`star-map__link${
                    healthy
                      ? " star-map__link--healthy"
                      : pending
                        ? " star-map__link--pending"
                        : " star-map__link--dead"
                  }`}
                  d={d}
                />
              </g>
            );
          })}
        </svg>
        )}
        {(projectsMode ? [] : bodies).map((position) => {
          const entry = instanceEntry(position.instanceId);
          return (
            <div
              key={position.instanceId}
              className={`star-map__anchor${
                overview ? " star-map__anchor--overview" : ""
              }`}
              style={{
                left: position.x,
                top: position.y,
                // In overview the body is the only thing naming the
                // machine — its cards are gone — so it counter-scales with
                // the cloud labels rather than shrinking into the sky. The
                // translate keeps it centred on its anchor point; the
                // scale is applied about that same centre.
                ...(overview
                  ? {
                      transform: `translate(-50%, -50%) scale(${chromeScale})`,
                    }
                  : {}),
              }}
            >
              <StarMapInstanceCard
                instanceId={position.instanceId}
                label={
                  displayLabelPartsById.get(position.instanceId)?.label
                  ?? entry.label
                }
                shortLabel={
                  displayLabelPartsById.get(position.instanceId)?.shortLabel
                }
                profileName={
                  displayLabelPartsById.get(position.instanceId)?.profileName
                }
                icon={celestialIcons.iconFor(
                  position.instanceId === localInstanceId
                    ? undefined
                    : position.instanceId,
                )}
                status={
                  position.instanceId === localInstanceId
                    ? health?.status === "disabled"
                      ? "listening"
                      : health?.status ?? "listening"
                    : entry.peer?.status ?? "disconnected"
                }
                isLocal={position.instanceId === localInstanceId}
                isHub={position.isHub}
                unreachable={remote.unreachableInstanceIds.has(
                  position.instanceId,
                )}
                selected={selectedInstanceId === position.instanceId}
                onSelect={() =>
                  setSelectedInstanceId((current) =>
                    current === position.instanceId
                      ? undefined
                      : position.instanceId,
                  )
                }
                onOpen={() => openInstance(position.instanceId)}
                onLoadMoreThreads={
                  (position.instanceId === localInstanceId ? localFeed.hasMore : remote.hasMoreInstanceIds.has(position.instanceId))
                    && (position.instanceId === localInstanceId || entry.peer?.status === "connected")
                    ? () => loadMoreOwnerThreads(position.instanceId) : undefined
                }
                loadingThreads={loadingThreadInstances.has(position.instanceId)}
                onToggleLoad={
                  props.desktopApi?.readFederationInstanceLoad
                  && health
                  && (position.instanceId === localInstanceId
                    || entry.peer?.status === "connected")
                    ? () => toggleLoadCard(position.instanceId)
                    : undefined
                }
                loadShown={loadCardInstances.has(position.instanceId)}
                onIntake={
                  props.desktopApi?.dispatchStarMapIntake
                  && (position.instanceId === localInstanceId
                    || entry.peer?.status === "connected")
                    ? () =>
                        setIntakeTarget({
                          instanceId: position.instanceId,
                          label: entry.label,
                          icon: celestialIcons.iconFor(
                            position.instanceId === localInstanceId
                              ? undefined
                              : position.instanceId,
                          ),
                          federationTarget:
                            position.instanceId === localInstanceId
                              ? undefined
                              : {
                                  scope: "remote",
                                  instanceId: position.instanceId,
                                },
                        })
                    : undefined
                }
              />
            </div>
          );
        })}
        {(projectsMode ? [] : bodies).map((position) => renderCloud(position))}
        {marquee ? (
          <div
            className="star-map__marquee"
            style={{
              left: marquee.x,
              top: marquee.y,
              width: marquee.width,
              height: marquee.height,
              // Drawn inside the zoomed canvas, so its edge is sized in
              // canvas units to land at a constant thickness on screen.
              borderWidth: 1 / overlayScale,
              borderRadius: 4 / overlayScale,
            }}
          />
        ) : null}
        {activeGuides.length > 0 ? (
          <svg
            className="star-map__guides"
            width={panZoomCanvas.width || viewportSize.width}
            height={panZoomCanvas.height || viewportSize.height}
            aria-hidden="true"
          >
            {activeGuides.map((guide, index) => (
              <line
                className="star-map__guide"
                key={index}
                // Same reason as the marquee's border: the canvas scale is
                // a CSS transform on an ancestor, so the stroke has to be
                // divided by it by hand.
                strokeWidth={1 / overlayScale}
                strokeDasharray={`${3 / overlayScale} ${3 / overlayScale}`}
                x1={guide.axis === "x" ? guide.at : guide.start}
                x2={guide.axis === "x" ? guide.at : guide.end}
                y1={guide.axis === "x" ? guide.start : guide.at}
                y2={guide.axis === "x" ? guide.end : guide.at}
              />
            ))}
          </svg>
        ) : null}
        {projectsMode && projectLayout.arms.length > 0 ? (
          <svg
            className="star-map__arms"
            width={projectLayout.canvasWidth}
            height={projectLayout.canvasHeight}
            aria-hidden="true"
          >
            {projectLayout.arms.map((d, index) => (
              <path className="star-map__arm" d={d} key={index} />
            ))}
          </svg>
        ) : null}
        {!overview ? <StarMapStackEdges threads={localThreads} rects={flightRects} instanceId={localInstanceId} /> : null}
        {projectsMode
          ? projectLayout.projects.map((placement) => {
              const project = projects.find(
                (entry) => entry.key === placement.key,
              );
              const cloud = projectClouds?.get(placement.key);
              if (!project || !cloud) return null;
              return (
                <div
                  key={`project:${placement.key}`}
                  className="star-map__project-cloud"
                  style={{ left: placement.x, top: placement.y }}
                >
                  <StarMapProjectBody
                    label={project.label}
                    projectKey={project.key}
                    threadCount={project.totalThreadCount ?? project.threads.length}
                    onRestartThreads={projectRecoveryMembers.has(project.key)
                      ? () => { for (const member of projectRecoveryMembers.get(project.key)!) {
                        void projectPages.controller.restart(starMapProjectResource(member.instanceId, member.directoryKey));
                      } } : undefined}
                    onLoadMoreThreads={projectPageMembers.has(project.key)
                      ? () => { for (const member of projectPageMembers.get(project.key)!) {
                        const id = starMapProjectResource(member.instanceId, member.directoryKey);
                        const first = projectPages.state.resources.get(id)?.state.page?.entries[0]?.row.ref;
                        if (first) projectPages.controller.setVisibleAnchor(id, { kind: "thread", ref: first });
                        void projectPages.controller.loadMore(id);
                      } }
                      : undefined}
                    loadingThreads={(projectRecoveryMembers.get(project.key) ?? projectPageMembers.get(project.key))?.some((member) =>
                      projectPages.state.resources.get(starMapProjectResource(member.instanceId, member.directoryKey))?.loading)}
                    // In overview the body is the only thing naming the
                    // project, so it counter-scales to stay readable —
                    // the same treatment instance bodies get.
                    scale={overview ? chromeScale : 1}
                  />
                  {(overview ? [] : cloud.threads).map((thread, index) => {
                    const threadKey = buildThreadIdentityKey(
                      thread.source,
                      thread.id,
                    );
                    // Every card here came out of `attentionByInstance`, so
                    // the owner is always present; fall back to the local
                    // instance rather than inventing an empty id.
                    const owner =
                      projectThreadOwner(thread) ?? localInstanceId;
                    // One key per card: it addresses the seat, the
                    // selection, the offset and the drag, and rebuilding
                    // it at each of those cost a thread-identity key per
                    // use on a surface that re-renders per streamed delta.
                    const cardKey = projectCardKey(thread);
                    const seat = projectSeats.get(cardKey);
                    const cardOffset = projectOffsets.get(cardKey);
                    return (
                      <StarMapThreadCard
                        key={cardKey}
                        thread={thread}
                        sessionKeys={
                          owner === localInstanceId
                            ? props.sessionKeys
                            : undefined
                        }
                        hasUnsentDraft={
                          draftThreadKeys?.[threadKey] === true
                        }
                        entering={enteringThreadKeys.has(threadKey)}
                        located={locatedThreadKey === threadKey}
                        highlighted={highlightedThreadKeys.has(threadKey)}
                        instanceIcon={celestialIcons.iconFor(
                          owner === localInstanceId ? undefined : owner,
                        )}
                        cardKey={cardKey}
                        // Selection was never wired here: the lens had no
                        // cloud pill to sweep a group with, so a selected
                        // card had no way to become one. The parent/child
                        // pills give it one, and a pill that reports
                        // `aria-pressed` while nothing highlights is worse
                        // than no pill.
                        selected={selection.has(cardKey)}
                        onToggleSelect={() => toggleSelected(cardKey)}
                        // See `projectBaseSlot`: a placed card hangs off
                        // its cloud's centre, an unplaced one off its
                        // seat, and the rect map reads the same rule.
                        baseSlot={
                          seat ? projectBaseSlot(seat, cardOffset) : cloud.slots[index]
                        }
                        offset={cardOffset}
                        drag={projectDragFor(cardKey)}
                        width={ORBIT_CARD_WIDTH}
                        // Cloud slots hang from the card's top edge, unlike
                        // the ring slots this lens used to seat from.
                        // Clamped like the orbit lens: a project draws more
                        // cards than the old sixteen-card ring did, and a
                        // card that climbs past the cap paints over the
                        // cloud chrome above it (star-map-z-layers).
                        stackIndex={Math.min(index, STAR_MAP_CARD_MAX_Z)}
                        // The project IS the sun here, so the project chip
                        // is redundant; the machine is what you cannot
                        // otherwise tell, so the instance chip earns its
                        // place instead.
                        cardFields={{
                          ...preferences.cardFields,
                          primaryDirectory: false,
                          secondaryDirectories: false,
                        }}
                        showInstanceChip
                        menuActions={cardMenuActions(thread, owner)}
                        onOpen={openThread}
                      />
                    );
                  })}
                  {cloud.clusters.map((cluster) => {
                    // The project body already names the catch-all cloud
                    // and counts it. Labelling it again puts the project's
                    // own name on the map twice, a step from the confusion
                    // this lens exists to avoid — so only the parent/child
                    // clouds, which the body cannot name, get a caption.
                    if (cluster.chromeless || !cluster.isParentGroup) {
                      return null;
                    }
                    const clusterCardKeys = cluster.threads
                      .slice(0, cluster.visibleCount)
                      .map((member) => projectCardKey(member));
                    const allSelected =
                      clusterCardKeys.length > 0
                      && clusterCardKeys.every((key) => selection.has(key));
                    return (
                      <button
                        key={`project-cluster-label:${cluster.key}`}
                        type="button"
                        className={`star-map__cluster-label star-map__cluster-label--parent${
                          overview ? " star-map__cluster-label--overview" : ""
                        }`}
                        style={{
                          left: cluster.labelSlot.dx,
                          top: overview
                            ? cluster.center.y
                            : cluster.labelSlot.dy,
                          ...(overview
                            ? {
                                transform: `translate(-50%, -50%) scale(${chromeScale})`,
                              }
                            : {}),
                        }}
                        aria-pressed={allSelected}
                        aria-label={parentClusterSelectLabel({
                          label: cluster.label,
                          threadCount: cluster.threads.length,
                        })}
                        onClick={() => toggleCardKeySelection(clusterCardKeys)}
                      >
                        <span
                          className="star-map__cluster-kind"
                          aria-hidden="true"
                        >
                          ↳
                        </span>
                        <span className="star-map__cluster-name">
                          {cluster.label}
                        </span>
                        <span className="star-map__cluster-count">
                          {cluster.threads.length}
                        </span>
                      </button>
                    );
                  })}
                  {/* Per-cloud overflow, and it works: the flat ring this
                      replaced printed one "+N more" for the whole body and
                      gave the operator no way to see those threads. */}
                  {overview
                    ? null
                    : cloud.clusters.map((cluster) =>
                        // This chip only expands and collapses what is
                        // already loaded. A cloud whose declared count runs
                        // ahead of its cards has a chip slot but nothing to
                        // toggle — the body's own "Load more" fetches those.
                        cluster.overflowSlot
                        && (cluster.overflow > 0 || cluster.expandable) ? (
                          <button
                            key={`project-cluster-overflow:${cluster.key}`}
                            type="button"
                            className="star-map__cluster-overflow"
                            style={{
                              left: cluster.overflowSlot.dx,
                              top: cluster.overflowSlot.dy,
                            }}
                            aria-label={
                              cluster.overflow > 0
                                ? `Show ${cluster.overflow} more ${cluster.label} threads`
                                : `Show fewer ${cluster.label} threads`
                            }
                            onClick={() =>
                              toggleProjectClusterExpanded(
                                project.key,
                                cluster.key,
                              )
                            }
                          >
                            {cluster.overflow > 0
                              ? `+${cluster.overflow} more`
                              : "Show fewer"}
                          </button>
                        ) : null,
                      )}
                </div>
              );
            })
          : null}
        {chatTetherPaths}
        {/* Chat cards live INSIDE `.star-map__canvas`: they are objects in
            the galaxy, not windows over it. Panning away and coming back
            finds the open chats exactly where they were left, which is the
            whole point of opening five of them and scooting off. */}
        {chatCards.cards.map((card) => {
          // The card list stores the summary captured at open time, but the
          // composer's settings chip reads model / effort / access from it,
          // so serve the freshest row the feeds carry and fall back to the
          // stored snapshot when the thread has left its feed.
          const liveThread = liveChatCardThreads?.get(card.key) ?? card.thread;
          const target = liveThread.federation?.ref.target;
          const cardInstanceId =
            target && isRemoteFederationTarget(target)
              ? target.instanceId
              : undefined;
          const cardZ = STAR_MAP_CHAT_CARD_BASE_Z + chatCards.depthOf(card.key);
          return (
            <StarMapChatCard
              active={active}
              // NOT `card.key`: that embeds the owner instance id, which is
              // the `"local"` placeholder until federation health resolves
              // and `remapOwner` rewrites it. Keying on it remounts every
              // open card at that moment. `cardKey` below stays the real
              // key — only React's identity is normalized.
              key={starMapChatCardReactKey(card, localInstanceId)}
              cardKey={card.key}
              composerDraftStore={props.composerDraftStore}
              desktopApi={props.desktopApi}
              instanceIcon={celestialIcons.iconFor(cardInstanceId)}
              instanceLabel={
                cardInstanceId
                  ? displayLabelById.get(cardInstanceId)
                  : displayLabelById.get(localInstanceId ?? "")
              }
              onClose={chatCards.close}
              onOpenFull={openThreadFully}
              onUserRepliedToThread={reportUserRepliedToThread}
              onRefreshNavigation={() =>
                refreshOwner(cardInstanceId ?? localInstanceId)
              }
              onGuidesChange={setActiveGuides}
              onRaise={chatCards.raise}
              onRectCommit={commitChatCardRect}
              onRectChange={chatCards.setRect}
              pastedImageMaxPatches={props.pastedImageMaxPatches}
              reviewAutoFixDefault={props.reviewAutoFixDefault}
              rect={card.rect}
              resolveRect={(rect, kind) =>
                resolveChatCardRect(card.key, rect, kind)
              }
              thread={liveThread}
              scale={view.scale}
              bounds={panZoomCanvas}
              contextOpen={card.contextOpen}
              terminalOpen={card.terminalOpen}
              onToggleContext={chatCards.toggleContext}
              onToggleTerminal={chatCards.toggleTerminal}
              zIndex={cardZ}
            />
          );
        })}
        {/* Satellites, docked to their hosts. Rects derive from the host's
            on every render, so the group moves as one for free; they hide
            with the thread cards in overview, where nothing card-sized is
            readable anyway. */}
        {overview
          ? null
          : chatCards.cards.map((card) => {
              if (!card.contextOpen && !card.terminalOpen) return null;
              const cardZ =
                STAR_MAP_CHAT_CARD_BASE_Z + chatCards.depthOf(card.key);
              return (
                <div key={`satellites:${card.key}`}>
                  {card.contextOpen ? (
                    <StarMapContextCard
                      cardKey={card.key}
                      desktopApi={props.desktopApi}
                      pricingDisplayOptions={props.pricingDisplayOptions}
                      thread={card.thread}
                      threadPricingSummaryEnabled={
                        props.threadPricingSummaryEnabled
                      }
                      rect={dockContextRect(card.rect)}
                      zIndex={cardZ}
                      onClose={() => chatCards.toggleContext(card.key)}
                    />
                  ) : null}
                  {card.terminalOpen ? (
                    <StarMapTerminalCard
                      desktopApi={props.desktopApi}
                      thread={card.thread}
                      threadKey={card.threadKey}
                      rect={dockTerminalRect(card.rect, {
                        contextOpen: card.contextOpen,
                        height:
                          card.terminalHeight ?? STAR_MAP_TERMINAL_CARD_HEIGHT,
                      })}
                      scale={view.scale}
                      zIndex={cardZ}
                      onClose={() => chatCards.toggleTerminal(card.key)}
                      onHeightChange={(height) =>
                        chatCards.setTerminalHeight(card.key, height)
                      }
                      onHeightCommit={(height) =>
                        chatCards.commitTerminalHeight(card.key, height)
                      }
                    />
                  ) : null}
                </div>
              );
            })}
        </div>
        {/* Every body the window is not showing, pointed at from the edge.
            A sibling of the CANVAS, inside the viewport: screen-space, so
            the canvas transform must not move it — but inside, because the
            viewport owns the non-passive wheel listener. Mounted beside the
            viewport instead, a wheel over an arrow pill reached no listener
            at all and the map froze under the cursor. `shouldStartCanvasPan`
            already excludes `button`, so being in the pan's subtree costs
            nothing. */}
        <StarMapEdgeArrows
          targets={edgeArrowTargets}
          obstacles={edgeArrowObstacles}
          subscribe={subscribeToLiveView}
          getView={readLiveView}
          getViewport={readLiveViewport}
          onFlyTo={flyToEdgeTarget}
        />
      </div>
      {jumpOpen ? (
        // The same palette the main window's ⌘K opens, doing the same job
        // for a different surface: there it scrolls a list to a row, here
        // it flies the camera to a card. Reused rather than rebuilt so the
        // matching rules, the peer search, and the keyboard model stay one
        // implementation — an operator who learns to type "#1771" in one
        // window should not find it means something else in the other.
        <SidebarSearchPopup
          threads={searchThreads}
          thinkingThreadKeys={props.sessionKeys?.thinkingThreadKeys}
          label="Fly to thread"
          placeholder="Fly to thread, PR #, branch · @project to narrow"
          onJumpToThread={flyToThread}
          onClose={() => setJumpOpen(false)}
        />
      ) : null}
      {intakeTarget ? (
        <IntakeDialog
          desktopApi={props.desktopApi}
          pastedImageMaxPatches={props.pastedImageMaxPatches}
          target={intakeTarget}
          onClose={() => setIntakeTarget(undefined)}
          onCreated={(created) => {
            const threadKey = buildThreadIdentityKey(
              created.backend as NavigationThreadSummary["source"],
              created.threadId,
            );
            // The entering mark is placed by the reveal effect, once the feed
            // actually carries the thread. Marking now would expire before
            // the card exists.
            setPendingIntakeReveal({
              instanceId: created.instanceId,
              threadKey,
            });
            if (created.instanceId === localInstanceId) {
              void onRefreshLocalThreads();
            } else {
              setRemoteRefreshNonce((nonce) => nonce + 1);
            }
          }}
        />
      ) : null}
      {renameTarget ? (
        <StarMapRenameDialog
          currentTitle={renameTarget.thread.title}
          onCancel={() => setRenameTarget(undefined)}
          onSubmit={(name) => {
            const target = renameTarget;
            setRenameTarget(undefined);
            const threadKey = buildThreadIdentityKey(
              target.thread.source,
              target.thread.id,
            );
            // Wear the new title NOW, for the same reason Archive hides
            // its card now: the owning feed refreshes on its own cadence,
            // and a card still showing the old title is indistinguishable
            // from a rename that did not happen.
            setRenamedTitles((current) => {
              // A second rename before the first one landed keeps the
              // ORIGINAL `previous`: `target.thread.title` is this
              // window's own optimistic title by then, and no feed will
              // ever report it back.
              const previous =
                current.get(threadKey)?.previous ?? target.thread.title;
              return new Map(current).set(threadKey, {
                applied: name,
                previous,
              });
            });
            runOnCardTargets({
              describeFailure: () => "Could not rename that thread",
              run: (entry) =>
                desktopApi
                  ?.renameThread?.({
                    backend: entry.thread.source,
                    federationTarget:
                      entry.thread.federation?.ref.target
                      ?? readRendererFederationTarget(),
                    name,
                    threadId: entry.thread.id,
                  })
                  .catch((error: unknown) => {
                    // The old title is the true one again.
                    setRenamedTitles((current) => {
                      if (!current.has(threadKey)) return current;
                      const next = new Map(current);
                      next.delete(threadKey);
                      return next;
                    });
                    // Rethrown so the run still reports the failure.
                    throw error;
                  }),
              targets: [target],
            });
          }}
        />
      ) : null}
      <AppNoticeStack
        desktopApi={desktopApi}
        durableNotices={undoNotices.durable}
        onDismissDurable={dismissUndoNotice}
        transientNotices={undoNotices.transient.map((notice) => ({ notice, onDismiss: () => dismissUndoNotice(notice.id) }))}
        onOpenThread={(link) => {
          if (link.instanceId) {
            const target = { scope: "remote" as const, instanceId: link.instanceId };
            void desktopApi?.openFederationWindow?.({
              target, initialThread: { target, backend: link.backend, threadId: link.threadId },
            });
          } else {
            void desktopApi?.openStarMapThreadInMainWindow?.({ backend: link.backend, threadId: link.threadId });
          }
        }}
      />
      {cardError || localFeed.error || remoteGeometryErrorText ? (
        <p className="star-map__card-error" role="alert">
          {cardError ?? localFeed.error ?? remoteGeometryErrorText}
          <button
            type="button"
            aria-label={cardError ? "Dismiss error" : "Retry navigation"}
            onClick={() => {
              if (cardError) setCardError(undefined);
              else if (localFeed.error) void localFeed.refresh();
              else if (remoteGeometryError) void remote.refreshInstance(remoteGeometryError[0]).catch(() => undefined);
            }}
          >
            {cardError ? "×" : "Retry"}
          </button>
        </p>
      ) : null}
      {/* The map's whole top band: chrome on the left, filter chips in the
          middle, and a right-hand slot for map actions. One grid row, so
          the three cannot reach each other - they used to be separately
          positioned islands and the chrome painted over the first filter
          chip. See `.star-map__top-band` for the drag model that lets a
          full-width band sit inside the window's only drag handle. */}
      <div className="star-map__top-band" ref={bandRef}>
        <div className="star-map__chrome">
          {/* Same wordmark primitive as the sidebar/Settings nav so the brand
              reads identically across every window (theme-contract test). */}
          <BrandLockup variant="sidebar" />
          {/* ⌘K is the map's only way to reach a card it is not drawing, and
              a keyboard-only door on a surface driven by the pointer is a
              door nobody finds. The chord rides the label so learning it
              costs one glance. */}
          <button
            type="button"
            className="star-map__filter-chip star-map__find"
            title="Find a thread on the map"
            onClick={() => setJumpOpen(true)}
          >
            <SearchIcon size={13} />
            <span>Find</span>
            {jumpChord === undefined ? null : (
              <span className="star-map__find-chord" aria-hidden="true">
                {jumpChord}
              </span>
            )}
          </button>
          <StarMapViewOptions
            preferences={preferences}
            onChange={applyPreferences}
            onResetView={resetView}
          />
        </div>
        {/* Two renderings of one control set, sitting where the operator
            already is — beside Find and View, not floating in the middle
            of the window. Both stay mounted at every width: the strip's
            chips are what the fit is measured from, so the one that is
            not showing has to keep its natural width or the measurement
            loses the input that would bring it back. */}
        <div className={`star-map__filters is-${filterFit}`}>
          <div
            className="star-map__filter-strip"
            role="group"
            aria-label="Thread filters"
            ref={filterStripRef}
          >
            {STAR_MAP_FILTERS.map((definition, index) => (
              <StarMapFilterChip
                key={definition.key}
                definition={definition}
                selection={filterSelection}
                count={filterCounts[definition.key]}
                countsKnown={facetCountsKnown}
                attentionKnown={attentionCountsKnown}
                attention={
                  definition.key === "attention" ? attentionCounts : undefined
                }
                showRemoteTurns={showRemoteTurns}
                reactions={
                  definition.key === "attention" ? attentionReactions : undefined
                }
                dropped={filterFit === "reduced" && droppableFilters.has(index)}
                onCycle={() => cycleFilter(definition.key)}
              />
            ))}
            {hasFilterSelection ? (
              <button
                type="button"
                className="star-map__filter-clear"
                onClick={clearFilters}
              >
                Clear
              </button>
            ) : null}
          </div>
          <StarMapFilterMenu
            selection={filterSelection}
            counts={filterCounts}
            countsKnown={facetCountsKnown}
            attentionKnown={attentionCountsKnown}
            attention={attentionCounts}
            showRemoteTurns={showRemoteTurns}
            reactions={attentionReactions}
            onCycle={cycleFilter}
            onClear={clearFilters}
          />
        </div>
        {/* The band's right slot, which #1788 reserved for the next
            map-level action. Same chip primitive as Find and View so the
            three read as one family. */}
        <div className="star-map__actions">
          <button
            type="button"
            className="star-map__filter-chip star-map__manager"
            aria-label="Ask the Star Map manager"
            disabled={manager.busy}
            onClick={manager.open}
          >
            {manager.busy ? "Opening…" : "Manager"}
          </button>
        </div>
      </div>
      {/* Two different settings can empty the map, and a blank star field
          looks identical either way. Name whichever one is responsible —
          and say nothing at all when the fleet is simply idle, because
          blaming a setting the operator did not touch is worse than
          silence. */}
      {matchedThreadCount === 0 && (hasFilterSelection || hiddenInstanceCount > 0) ? (
        <div className="star-map__empty" role="status">
          <p className="star-map__empty-title">
            {hasFilterSelection
              ? "No threads match these filters"
              : "No threads on the visible instances"}
          </p>
          {hiddenInstanceCount > 0 ? (
            <p className="star-map__empty-detail">
              {hiddenInstanceCount === 1
                ? "1 offline instance is hidden"
                : `${hiddenInstanceCount} offline instances are hidden`}
            </p>
          ) : null}
          <span className="star-map__empty-actions">
            {hasFilterSelection ? (
              <button
                type="button"
                className="star-map__empty-action"
                onClick={clearFilters}
              >
                Clear filters
              </button>
            ) : null}
            {hiddenInstanceCount > 0 ? (
              <button
                type="button"
                className="star-map__empty-action"
                onClick={showOfflineInstances}
              >
                Show offline instances
              </button>
            ) : null}
          </span>
        </div>
      ) : null}
      {/* Bottom-left: the keys the map flies with. */}
      <StarMapKeyHint held={heldCameraKeys} ref={keyHintRef} />
      {/* The only thing on the surface that admits a selection exists.
          `role="status"` so the count is heard, not just seen — the cards
          themselves carry no selected state to a screen reader. */}
      {selection.size > 0 ? (
        <div
          className="star-map__selection"
          ref={selectionBarRef}
          role="status"
          aria-live="polite"
        >
          <span>
            {selection.size === 1 ? "1 card selected" : `${selection.size} cards selected`}
          </span>
          {/* Projects cards carry no `drag` — a project is not an
              instance, so there is no arrangement row to persist an offset
              to — and offering a gesture that only pans the canvas is
              worse than offering none. */}
          <span className="star-map__selection-hint" aria-hidden="true">
            {projectsMode
              ? "⇧-click to amend"
              : "drag to move · ⇧-click to amend"}
          </span>
          <button
            type="button"
            className="star-map__selection-clear"
            onClick={() => setSelection(new Set())}
          >
            Clear
          </button>
        </div>
      ) : null}
    </div>
    </ThreadProviderCatalogsContext.Provider>
    </ThreadProvidersContext.Provider>
    </PullRequestMergeProvider>
    </ThreadPrWatchIndicatorsContext.Provider>
    </ThreadDependencyIndicatorsContext.Provider>
  );
}
