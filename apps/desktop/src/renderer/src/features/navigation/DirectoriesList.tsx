import { threadRowBatchSelected, threadRowInstanceKey } from "./thread-row-instance";
import { getDesktopApi } from "../../lib/desktop-api";
import type { NavigationPresentationOrder } from "./navigation-presentation-order";
import { navigationThreadSelectionKey } from "../../lib/navigation-query-state";
import type { NavigationPresentedThread } from "../../lib/navigation-loaded-rows";
import type { useBoundedNavigationWindow } from "../../lib/useBoundedNavigationWindow";
import { buildPresentedDirectoryChildren } from "./all-machines-presentation-order";
import { buildFilteredDirectoryPresentation, buildPagedDirectoryPresentation, type PagedDirectoryPresentation } from "./paged-directory-presentation";
import { usePagedDirectoryChildren } from "./usePagedDirectoryChildren";
import { settledSectionOf, useSettledAutoFold } from "./useSettledAutoFold";
import { shouldShowUnpinnedDivider } from "./unpinned-divider";
import { classifyDirectory } from "@pwragent/shared/directory-navigation";
import { formatDirectoryDisplayLabel } from "../../lib/scratch-workspace-labels";
import type { NavigationDirectoryView as NavigationDirectorySummary } from "../../lib/navigation-loaded-rows";
import {
  memo,
  useCallback,
  useEffect,
  Fragment,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  MessagingThreadBindingSummary,
  NavigationRelativePinMove,
  NavigationThreadSummary,
  NavigationRelativeChildMove,
  PrSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  comparePinnedDirectories,
  isPinnedDirectory,
  moveDirectoryKey,
} from "@pwragent/shared/directory-pins";
import { isKeptAtTopThread } from "@pwragent/shared/thread-pins";
import { formatSnoozeWakeTime, isThreadSnoozed } from "@pwragent/shared/contracts/thread-snooze";
import { isSubthreadLaunchpadKey } from "@pwragent/shared/contracts/navigation";
import {
  ChevronDownIcon,
  NewThreadIcon,
  PauseIcon,
  PinIcon,
  UnlinkedDotIcon,
} from "../../icons";
import { useEventCallback } from "../../lib/useEventCallback";
import {
  isRenamingRow,
  matchMoveHotkey,
  type RenamingThreadRow,
} from "./thread-action-hotkeys";
import {
  applyDirectoryDrop,
  resolveDirectoryDrop,
  type DirectoryDrop,
  type DirectoryDropBox,
} from "./directory-pin-drop";
import { useDropIndicatorController } from "./drag-drop";
import { beginPointerReorderDrag, type Point, type PointerReorderTarget } from "./pointer-reorder-drag";
import type { NestThreadHandler } from "./thread-nest-drop";
import { useSubthreadReorderDrag } from "./useSubthreadReorderDrag";
import type { ThreadQueuedMessageState } from "../../lib/useThreadQueuedMessageIndicators";
import {
  threadSummaryIdentityKey,
  threadSupportsFederationCapability,
} from "../../lib/federated-thread-events";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import { isFederationViewerWindow, readRendererFederationTarget } from "../../lib/federation-window";
import {
  ConsolidatedProjectMachineStack,
  useAllMachinesViewContext,
} from "../federation/AllMachinesControls";
import type { ConsolidatedProjectGroup } from "@pwragent/shared/federation-project-consolidation";
import { KeepAtTopSlot } from "./KeepAtTopSlot";
import type { ProjectHeaderCardHandle } from "./ProjectHeaderCard";
import { SidebarShowMore } from "./SidebarShowMore";
import { useThreadPinOrdering, type ThreadPinScope } from "./useThreadPinOrdering";
import { renderSubthreadPages } from "./SubthreadPagination";
import { ThinkingScanner } from "../thread-detail/ThinkingScanner";
import {
  SignalCount,
  type SignalCountTone,
} from "../../components/SignalCount";
import {
  hasNativeSubAgents,
  isSubthreadSectionCollapsed,
  NativeSubAgentsDisclosure,
} from "./NativeSubAgentsDisclosure";
import { ThreadRow, type ThreadRowRef } from "./ThreadRow";
import {
  formatActiveThreadCount,
  formatLocalActiveThreadCount,
  formatRemoteActiveThreadCount,
  formatReviewThreadCount,
} from "./ThreadRowStatus";

import {
  useNavigationDirectoryDisclosure,
  type NavigationDirectoryDisclosure,
} from "../../lib/useNavigationDirectoryDisclosure";
import {
  canFoldSubthreads,
  getSubthreadDisclosureCount,
  ordinaryChildCountOf,
  subthreadTrayContent,
} from "./subthread-trays";
import { useDirectoryTrays } from "./useDirectoryTrays";
import {
  indexStartingSubthreads,
  interleaveStartingSubthreads,
  isSubthreadLaunchpadDraft,
  selectUnlandedStartingThreads,
  startingThreadIsSelected,
  type PendingSidebarRow,
} from "./StartingThreadRow";
import { indexStartingThreadHomes, withStartingPlaceholderDirectories } from "./starting-thread-home";
import { PendingThreadRow } from "./SubthreadDraftRow";
import type { SubthreadLaunchpadDraft } from "../../lib/useThreadNavigation";
import {
  jumpRelanding,
  jumpScrollPlan,
  jumpTailIsOffscreen,
  splitProjectTurnCounts,
  type JumpLanding,
} from "./project-index";
import {
  TOP_DOCK_RESERVE_CHANGE_EVENT,
  holdThreadDock,
  releaseThreadDockHold,
  topDockRegionOf,
  topDockReserve,
} from "./selected-thread-dock-reserve";
import {
  isStuckToListBottom,
  sectionDivider,
  sectionDividerExpanded,
  type DirectoryThreadSection,
} from "./directory-section-dom";
import { useDisclosurePressAnchor } from "./useDisclosurePressAnchor";
import type { AnchoredMenuRequest } from "../chrome/anchored-menu-placement";

/**
 * Scroll a project's section to the top of the lens, expanding it first.
 *
 * Each reveal waits for a selection, because its caller selects and reveals
 * in one gesture and the selection can land a render later. A launchpad
 * reveal (⌘K's project jump, a selected launchpad) waits for that project's
 * launchpad. A reveal from the thread header's project name names the thread
 * it was clicked from instead: it keeps that row in view, and flashes the
 * project's summary, because that click can also switch the lens and the
 * eye needs somewhere to land.
 *
 * A jump from the project index waits for nothing: it moves the list and
 * leaves the selection alone, and flashes the summary for the same reason.
 */
export type ProjectRevealRequest = {
  key: string;
  selectedThreadKey?: string;
  jump?: true;
};

/** How long a header reveal outlines the project's summary. */
const PROJECT_REVEAL_FLASH_MS = 1200;

type DirectoriesListProps = {
  presentationOrder?: NavigationPresentationOrder;
  /**
   * The Directories thread filter, while one is on: every listed project
   * opens for the view (its saved fold untouched) and draws only the threads
   * `matches` accepts, each as its own row, with no Unpinned, Snoozed or
   * Settled section. `openKeys` are the projects the owner says match; absent
   * (an owner that predates the filter), each project keeps its fold.
   */
  threadFilter?: {
    matches: (thread: NavigationThreadSummary) => boolean;
    openKeys?: ReadonlySet<string>;
  };
  /**
   * Threads still starting, and sub-threads still being written. Each
   * renders in the slot its thread will take: under its parent, or in its
   * project where a new top-level thread sorts.
   */
  startingThreads?: PendingSidebarRow[];
  onSelectStartingThread?: (entry: PendingSidebarRow) => void;
  onOpenSubthreadDraftContextMenu?: (
    draft: SubthreadLaunchpadDraft,
    position: { x: number; y: number },
  ) => void;
  /**
   * Shown when no project has a row. Defaults to the lens's own reading; the
   * Sidebar says "No threads yet." when no thread exists in any lens.
   */
  emptyLabel?: string;
  /**
   * The lane's last item (the start actions), after every directory, so it
   * scrolls with them. Also follows the empty state.
   */
  footer?: ReactNode;
  pagedNavigation?: ReturnType<typeof useBoundedNavigationWindow>;
  selectedThreadDirectoryKeys?: readonly string[];
  directoryDisclosure?: NavigationDirectoryDisclosure;
  approvalRequestThreadKeys?: Record<string, boolean>;
  /** Thread keys with a live integrated terminal in the main process. */
  terminalThreadKeys?: Record<string, boolean>;
  inputRequestThreadKeys?: Record<string, boolean>;
  queuedMessageThreadKeys?: Record<string, ThreadQueuedMessageState>;
  draftThreadKeys?: Record<string, boolean>;
  composerSourceThreadKey?: string;
  /** The thread whose ⋮ actions menu is open, for that button's `aria-expanded`. */
  actionsMenuThreadKey?: string;
  /** The row whose title is a rename field. */
  renamingRow?: RenamingThreadRow;
  onRequestRenameThread?: (thread: NavigationThreadSummary, row: ThreadRowRef) => void;
  onCommitRenameThread?: (thread: NavigationThreadSummary, name: string | null) => void;
  directories: NavigationDirectorySummary[];
  /** Expand and scroll to a project. Focus stays where it is: the launchpad's composer takes it. */
  projectReveal?: ProjectRevealRequest;
  onProjectRevealComplete?: () => void;
  revealSelectedThreadRequest?: number;
  selectedItemKey?: string;
  selectedDirectoryKeys?: ReadonlySet<string>;
  batchThreadKeys?: ReadonlySet<string>;
  thinkingThreadKeys?: Record<string, boolean>;
  agentCommandThreadKeys?: Record<string, boolean>;
  threads: NavigationThreadSummary[];
  onOpenThreadContextMenu: (
    thread: NavigationThreadSummary,
    position: { x: number; y: number }
  ) => void;
  onOpenPullRequestContextMenu?: (
    thread: NavigationThreadSummary,
    pr: PrSummary,
    position: AnchoredMenuRequest
  ) => void;
  onOpenLaunchpad: (
    directory: NavigationDirectorySummary,
    preferredBackend?: AppServerBackendKind
  ) => Promise<void>;
  /**
   * Opens the "New chat on <machine>" menu for this row's launchpad button.
   * Absent when the federation has no peers to offer, which is what keeps the
   * split-button chevron from rendering on a single-instance install.
   */
  onOpenFederationTargetMenu?: (
    directory: NavigationDirectorySummary,
    position: AnchoredMenuRequest,
  ) => void;
  /** Directory key whose federation target menu is currently open, if any. */
  openFederationTargetMenuDirectoryKey?: string;
  /**
   * The sidebar's project card (path, Show in Finder, Copy Path, New thread
   * on), which each project header opens on hover. Absent turns it off.
   */
  projectCardRef?: RefObject<ProjectHeaderCardHandle | null>;
  onRevealSelectedThreadComplete?: (request: number) => void;
  onSelectThread: (
    thread: NavigationThreadSummary,
    event: MouseEvent<HTMLElement>,
    selectionOrder: Pick<ThreadRowRef, "directoryKey" | "threadKey">[],
    row: ThreadRowRef,
  ) => void;
  onSelectDirectory?: (
    directory: NavigationDirectorySummary,
    event: MouseEvent<HTMLButtonElement>,
    selectionOrder: string[],
  ) => void;
  onPrefetchPullRequests?: (thread: NavigationThreadSummary) => void;
  onPrefetchGitWorkingState?: (thread: NavigationThreadSummary) => void;
  onPrefetchTranscript?: (thread: NavigationThreadSummary) => void;
  /** One PR from its chip, or every PR from Detach all. */
  onDetachPullRequests?: (
    thread: NavigationThreadSummary,
    prs: readonly PrSummary[],
  ) => void;
  onReorderThreadPins?: (orderedThreadKeys: string[], move?: NavigationRelativePinMove) => Promise<void>;
  onUpdateSubthreadOrder?: (
    parent: NavigationThreadSummary,
    move: NavigationRelativeChildMove,
  ) => Promise<void>;
  /** A thread dropped on another row becomes its sub-thread. */
  onNestThread?: NestThreadHandler;
  onSetSubthreadsCollapsed?: (
    parent: NavigationThreadSummary,
    collapsed: boolean,
  ) => Promise<void>;
  /**
   * Directory pinning (plan 2026-05-09-002, Unit K). When both
   * handlers are provided, directory rows are draggable + the
   * pinned section + divider render. Mirror of the thread-pin props
   * minus the per-backend dimension.
   */
  onSetDirectoryPin?: (
    directory: NavigationDirectorySummary,
    pinned: boolean,
  ) => Promise<void>;
  onReorderDirectoryPins?: (directoryKeys: string[], move?: NavigationRelativePinMove) => Promise<void>;
  onSetDirectoryThreadsCollapsed?: (
    directory: NavigationDirectorySummary,
    collapsed: boolean,
  ) => Promise<void>;
  /** Folds or opens a project's Settled section. */
  onSetDirectorySettledCollapsed?: (
    directory: NavigationDirectorySummary,
    collapsed: boolean,
  ) => Promise<void>;
  /** Opens (or toggles) the "Archive Settled ▸" menu anchored to the Settled section header. */
  onOpenArchiveSettledMenu?: (
    directory: NavigationDirectorySummary,
    position: AnchoredMenuRequest,
    options?: { toggle?: boolean },
  ) => void;
  /** Directory key whose Archive Settled menu is currently open, if any. */
  openArchiveSettledMenuDirectoryKey?: string;
  /** Folds or opens a project's Snoozed section. */
  onSetDirectorySnoozedCollapsed?: (
    directory: NavigationDirectorySummary,
    collapsed: boolean,
  ) => Promise<void>;
  /** Single renderer snooze wake clock timestamp. */
  snoozeClockNow?: number;
  /**
   * Opens the directory context menu at the cursor position. Sidebar
   * owns the menu (so it can escape the sidebar's scroll container,
   * mirroring the thread context menu). DirectoriesList only knows
   * "user right-clicked this directory at (x, y); please show the
   * menu." Workspace/unlinked rows must not invoke this — see the
   * row-level guard in `renderDirectoryRow`.
   */
  onOpenDirectoryContextMenu?: (
    directory: NavigationDirectorySummary,
    position: AnchoredMenuRequest,
  ) => void;
  /**
   * Whether a placeholder row (a peer's project with no local checkout)
   * opens the project menu. It does only for its peer project's Forge
   * Automation; without this it opens none.
   */
  placeholderOffersDirectoryContextMenu?: (
    directory: NavigationDirectorySummary,
  ) => boolean;
  onSetReaction?: (
    thread: NavigationThreadSummary,
    emoji: string,
    present: boolean,
  ) => Promise<void>;
  onSetThreadPin?: (
    thread: NavigationThreadSummary,
    pinned: boolean,
  ) => Promise<void>;
  onUnbindMessagingBinding?: (
    thread: NavigationThreadSummary,
    binding: MessagingThreadBindingSummary,
  ) => Promise<void>;
};

/** The selection key of a project's launchpad. */
export function buildLaunchpadSelectionKey(directoryKey: string): string {
  return `launchpad:${directoryKey}`;
}

/**
 * Window in which a post-drag synthetic `click` is suppressed.
 * Chrome/Electron fire the synthetic click immediately after
 * `dragend`, well under 50ms apart. 150ms gives margin for slow
 * frames without swallowing the user's next intentional click.
 */
const POST_DRAG_CLICK_SUPPRESS_MS = 150;

/**
 * How long opening a section from the bottom of the list waits for the owner
 * to render it before its scroll is dropped. A failed or rejected change must
 * not move the list on some unrelated later render.
 */
const OPEN_FROM_BOTTOM_TIMEOUT_MS = 2000;

const EMPTY_EXPANDED_DIRECTORY_THREAD_MODEL: PagedDirectoryPresentation = {
  unpinnedThreads: [],
  selectedUnpinnedThreads: [],
  childThreadsByParentKey: new Map(),
  ownerChildOrder: new Map(),
  ordinaryChildCounts: new Map(),
  directoryPinnedThreads: [],
  directoryThreadsCollapsed: false,
  directoryUnpinnedThreadCount: 0,
  snoozedThreads: [],
  selectedSnoozedThreads: [],
  snoozedCollapsed: true,
  directorySnoozedThreadCount: 0,
  settledThreads: [],
  selectedSettledThreads: [],
  settledCollapsed: true,
  directorySettledThreadCount: 0,
};

/**
 * The user can pin both `kind: "directory"` and `kind: "workspace"`
 * entries — both are named entries they click in the sidebar. Only
 * `kind: "unlinked"` (the synthetic catch-all for threads with no
 * linked directory) is excluded. Keep this policy in one place so
 * the IPC guard, snapshot builder, and renderer guards can't drift
 * apart. See plan 2026-05-09-002 Unit K.
 */
export function isPinnableDirectoryKind(
  directory: Pick<NavigationDirectorySummary, "kind" | "localAvailability">,
): boolean {
  return directory.localAvailability !== "unconfigured"
    && (directory.kind === "directory" || directory.kind === "workspace");
}

/**
 * Drives the row's orange "has-draft" marker. This means "you have composed
 * something here" — typed text or attached images — and nothing else.
 *
 * `settingsTouchedAt` is deliberately NOT part of it. That stamp records that
 * the user picked a model / reasoning level / access mode for this project,
 * which is a sticky preference we keep, not an unsent draft. Including it made
 * every project the user had ever configured look permanently half-drafted, and
 * the marker survived Cancel because the stamp is persisted.
 */
export function hasPendingLaunchpadState(directory: NavigationDirectorySummary): boolean {
  const launchpad = directory.launchpad;
  if (!launchpad) {
    return false;
  }

  return (
    launchpad.prompt.trim().length > 0 ||
    (launchpad.imageAttachments?.length ?? 0) > 0
  );
}

/**
 * What a thread row's handlers need from the directory section it renders
 * under. `renderDirectoryRow` fills one of these per directory during render;
 * the row reports its `ThreadRowRef` back and the handler looks the entry up,
 * which is what lets this list hand every row the SAME handler instead of a
 * closure built per row. A closure per row is a new function on every render,
 * and the row's `memo` cannot bail out past one.
 */
type DirectoryRowContext = {
  directory: NavigationDirectorySummary;
  selectionOrder: string[];
};

function getDirectoryRowLinkedDirectoryMode(
  thread: NavigationThreadSummary,
): "kind" | "label" {
  // A literal "worktree" or "local" chip is useful for a thread with one
  // workspace. Once a thread spans projects, collapsing by kind hides the
  // additional roots (and makes one root stand in for all of them). Reuse the
  // label chips from Updated/Created so every linked project stays visible.
  return thread.linkedDirectories.length > 1 ? "label" : "kind";
}

/**
 * One activity count in a directory header.
 *
 * `SignalCount`'s shape, which is the Attention tab's shape directly above
 * it: the mark, then the digits. The words ("active", "to review") live in
 * the tooltip — a directory row is a dense line already carrying a chevron,
 * a folder glyph, an elided path, and a new-thread button, and two trailing
 * phrases pushed the label they belong to down to a few characters.
 *
 * This read count-then-mark until the rail and the tab were two renderings
 * of one idea. That order existed to hold the mark at a constant x down the
 * right-aligned rail; the flip keeps that with a fixed two-digit box on the
 * digits instead (`.directory-row__summary-meta .signal-count__value`), so
 * a 1-digit row and a 2-digit row still line their marks up.
 *
 * Not `aria-hidden`, unlike the tab's readouts: the tab spells every count
 * out in its control's `aria-label`, and here the digits ARE the
 * announcement, with the tooltip text as the description.
 *
 * The scanner and the orange cookie are the same marks the thread rows below
 * use for the same two states, so the header reads as a summary of the rows
 * rather than a second vocabulary. `useViewportTooltip` rather than `title`
 * because the sidebar clips, and because a native tooltip is a
 * browser-default control.
 *
 * The portal node is a sibling of the count, not a child of it. A React
 * portal still propagates events through the React tree, and this count
 * renders inside the directory summary `<button>` — so a tooltip nested here
 * would route its events into that button's onClick. `.viewport-tooltip` sets
 * `pointer-events: none` today, which masks it, but every other call site in
 * the app keeps the node outside the interactive element and a structured
 * hover card (which AGENTS.md contemplates) would not be inert.
 */
function DirectoryCount(props: {
  activeCount?: number;
  remoteActiveCount?: number;
  className: string;
  count: number;
  indicator: ReactElement;
  reviewCount?: number;
  tone: SignalCountTone;
  tooltipText: string;
}) {
  const tooltip = useViewportTooltip({ className: "viewport-tooltip" });

  return (
    <>
      <SignalCount
        className={props.className}
        count={props.count}
        data={{
          "data-active-thread-count": props.activeCount,
          "data-remote-active-thread-count": props.remoteActiveCount,
          "data-review-thread-count": props.reviewCount,
        }}
        indicator={props.indicator}
        tone={props.tone}
        onMouseEnter={(event) =>
          tooltip.show(event.currentTarget, props.tooltipText)
        }
        onMouseLeave={tooltip.hide}
      />
      {tooltip.tooltipNode}
    </>
  );
}

export const DirectoriesList = memo(function DirectoriesList(props: DirectoriesListProps) {
  const allMachinesCtx = useAllMachinesViewContext();
  const localDisclosure = useNavigationDirectoryDisclosure();
  const {
    expandedByKey, setExpandedByKey,
    previousSelectedItemKeyRef, handledRevealRequestRef,
  } =
    props.directoryDisclosure ?? localDisclosure;
  const unavailableDirectoryTooltip = useViewportTooltip({
    className: "viewport-tooltip",
  });
  const dropIndicator = useDropIndicatorController();
  // Folder drags (pinned project order). Pointer-driven like pins: see
  // `beginDirectoryDrag`. The list folds to its headers while one is held.
  const directoryDropIndicator = useDropIndicatorController();
  const directoryListRef = useRef<HTMLDivElement>(null);
  const directoryDividerRef = useRef<HTMLDivElement>(null);
  const directoryDragDisposeRef = useRef<(() => void) | undefined>(undefined);
  // The ghost Pin slot a folder drag opens while nothing is pinned.
  const directoryPinSlotRef = useRef<HTMLDivElement>(null);
  const [directoryPinSlotOpen, setDirectoryPinSlotOpen] = useState(false);
  useEffect(() => () => directoryDragDisposeRef.current?.(), []);
  // The Unpinned disclosure is no thread-pin drop target, stuck or in place:
  // a pin released over it stays put, and an unpinned card pins, as it does
  // anywhere (`app.css` keeps it hit-testable during a drag so the rows it
  // covers cannot take the drop). Its click is still
  // ignored for a moment after any drop, so the click a browser synthesizes
  // on release never also minimizes the section.
  const lastDirectoryThreadDropAtRef = useRef(0);
  // The Unpinned disclosure sticks just under its project's sticky
  // header, so a long project's divider stays one click away. CSS cannot read
  // a sibling's height, so each header publishes its own on its section as
  // `--directory-row-header-height`; it follows the title size and density
  // settings. Stable, so React attaches it once per header.
  const directoryHeaderObserverRef = useRef<ResizeObserver | undefined>(undefined);
  const observeDirectoryHeaderHeight = useCallback((element: HTMLDivElement | null) => {
    if (!element || typeof ResizeObserver === "undefined") return undefined;
    directoryHeaderObserverRef.current ??= new ResizeObserver((entries) => {
      for (const entry of entries) {
        const height = entry.borderBoxSize[0]?.blockSize;
        if (height === undefined) continue;
        const parent = entry.target.parentElement as HTMLElement | null;
        const value = `${height}px`;
        if (parent && parent.style.getPropertyValue("--directory-row-header-height") !== value) {
          parent.style.setProperty("--directory-row-header-height", value);
        }
      }
    });
    const observer = directoryHeaderObserverRef.current;
    observer.observe(element);
    return () => observer.unobserve(element);
  }, []);

  // Drag, the Keep at top slot, and ⌘⇧↑/↓, shared with the Pinned group in
  // Updated and Created so all of them edit the one global pin order the same way.
  const pinOrdering = useThreadPinOrdering({
    threads: props.threads,
    dropIndicator,
    onReorderThreadPins: props.onReorderThreadPins,
    onSetThreadPin: props.onSetThreadPin,
    onNestThread: props.onNestThread,
    onDrop: () => {
      lastDirectoryThreadDropAtRef.current = Date.now();
    },
  });
  const { threadsByKey, pinnedThreadKeys } = pinOrdering;
  const pagedChildren = usePagedDirectoryChildren({
    resources: props.pagedNavigation?.resources ?? new Map(), presentationOrder: props.presentationOrder, threadsByKey,
  });
  // All Machines has no owner pages: its merged order already holds the trays.
  const presentedChildren = useMemo(
    () => props.pagedNavigation || !props.presentationOrder ? undefined
      : buildPresentedDirectoryChildren(props.presentationOrder, threadsByKey),
    [props.pagedNavigation, props.presentationOrder, threadsByKey],
  );
  const readDirectoryTrays = useDirectoryTrays();
  const pointerDownSubthread = useSubthreadReorderDrag({
    threadByKey: threadsByKey,
    onUpdateSubthreadOrder: props.onUpdateSubthreadOrder,
    onNestThread: props.onNestThread,
  });

  // Directory pinning (plan 2026-05-09-002 Unit K). Same shape as
  // the thread pins above. The `pinnedDirectoryKeys` array is the
  // input to `moveDirectoryKey` for drag-reorder calculations.
  const directoryDragEnabled = Boolean(
    props.onSetDirectoryPin && props.onReorderDirectoryPins,
  );
  /**
   * Sub-thread launchpads (`subthread:<source>:<parent>:<mode>[:<machine>]`) are transient,
   * thread-scoped composers rendered inline under their parent thread — never a
   * project directory. The main-process snapshot already omits them, but the
   * renderer's launchpad merge synthesizes a `kind: "directory"` summary for the
   * one that's currently open, so filter them here too. Otherwise the open
   * composer shows up as a phantom row duplicating its parent's directory, and
   * (having no threads) it would be offered the "Remove Directory" action — which
   * would delete the overlay row of the sub-thread being composed.
   */
  const windowFederationTarget = useMemo(readRendererFederationTarget, []);
  // A peer's thread whose project has no row here lands in a placeholder
  // project that main adds when the thread arrives. Draw that row while the
  // thread starts, so the starting row is already where the thread lands.
  // The filter is its own step: starting rows update on every setup tick,
  // and the list must keep its identity unless a placeholder joins it.
  const listedDirectories = useMemo(
    () =>
      props.directories.filter(
        (directory) => !isSubthreadLaunchpadKey(directory.key),
      ),
    [props.directories],
  );
  const visibleDirectories = useMemo(
    () =>
      withStartingPlaceholderDirectories(
        listedDirectories,
        props.startingThreads,
        windowFederationTarget,
        ({ key, kind, label, localAvailability, repositoryKey, repositoryKeys }) => ({
          key, kind, label, localAvailability,
          ...(repositoryKey ? { repositoryKey } : {}),
          ...(repositoryKeys ? { repositoryKeys } : {}),
        }),
      ),
    [listedDirectories, props.startingThreads, windowFederationTarget],
  );
  // The projects a starting thread will render in: the row its thread lands
  // in. For a peer's thread that is the local project main files it under.
  // A sub-thread launchpad's own key names no project; its thread lands
  // under the parent's row.
  // Resolved once per list change: every directory row asks for each one.
  const startingThreadHomeKey = useMemo(() => indexStartingThreadHomes(visibleDirectories, windowFederationTarget),
    [visibleDirectories, windowFederationTarget]);
  const { startingThreadsWithoutProject, startingRootsByProject, unplacedByThread, startsInTray } = useMemo(() => {
    const waiting: PendingSidebarRow[] = [];
    const byProject = new Map<string, PendingSidebarRow[]>();
    const byThread = new Map<string, PendingSidebarRow[]>();
    const append = (map: Map<string, PendingSidebarRow[]>, key: string, row: PendingSidebarRow) => {
      const rows = map.get(key);
      if (rows) rows.push(row);
      else map.set(key, [row]);
    };
    for (const creation of props.startingThreads ?? []) {
      const home = startingThreadHomeKey(creation);
      if (home) {
        append(byProject, home, creation);
      } else {
        waiting.push(creation);
        if (creation.threadKey) append(byThread, creation.threadKey, creation);
        if (creation.parentThreadKey) append(byThread, creation.parentThreadKey, creation);
      }
    }
    return { startingThreadsWithoutProject: waiting, startingRootsByProject: byProject,
      unplacedByThread: byThread, startsInTray: indexStartingSubthreads(props.startingThreads ?? []) };
  }, [props.startingThreads, startingThreadHomeKey]);
  const startingThreadDirectoryKeys = useCallback((creation: PendingSidebarRow): string[] => {
    const parent = creation.parentThreadKey ? threadsByKey.get(creation.parentThreadKey) : undefined;
    if (parent) return parent.checkoutProject ? [parent.checkoutProject.key]
      : parent.linkedDirectories.map((linked) => classifyDirectory(linked).key);
    const homeKey = startingThreadHomeKey(creation);
    return homeKey ? [homeKey] : [];
  }, [startingThreadHomeKey, threadsByKey]);
  const selectedStartingThread = props.startingThreads?.find((creation) => startingThreadIsSelected(creation, props.selectedItemKey));
  const selectedStartingDirectoryKeys = useMemo(() => new Set(selectedStartingThread
    ? startingThreadDirectoryKeys(selectedStartingThread) : []), [selectedStartingThread, startingThreadDirectoryKeys]);
  const projectHeaders = useRef(new Map<string, HTMLButtonElement>());
  const { onClickCapture: recordDisclosurePress, release: releaseDisclosurePress } = useDisclosurePressAnchor({
    listRef: directoryListRef,
    projectHeader: (key) => projectHeaders.current.get(key),
  });
  // Scrolls a project back to the start of its Unpinned section: the divider
  // resting right under the stuck project header, the first unpinned row
  // below it. While the divider is stuck its box says where it sticks, not
  // where it sits in the list, so it is measured unstuck for one synchronous
  // layout read (nothing paints in between).
  //
  // The target is measured once more where the scroll ends. On the way, the
  // selected row can scroll out of view, and its dock then arrives at the
  // top and lowers where the header sticks: a short section would end up
  // under the header. Only a scroll that ended where it was sent is settled
  // again, so one the operator took over is left alone.
  const scrollToDirectoryThreads = (divider: HTMLElement): void => {
    const list = directoryListRef.current;
    const header = divider.closest(".directory-row")
      ?.querySelector<HTMLElement>(":scope > .directory-row__header");
    if (!list || !header) return;
    const target = (): number => {
      const position = divider.style.position;
      divider.style.position = "static";
      const restingTop = divider.getBoundingClientRect().top;
      divider.style.position = position;
      const stuckTop = list.getBoundingClientRect().top
        + topDockReserve(list)
        + header.getBoundingClientRect().height;
      return Math.round(list.scrollTop + restingTop - stuckTop);
    };
    const top = target();
    const sent = Math.max(0, Math.min(top, list.scrollHeight - list.clientHeight));
    // A scroll that goes nowhere ends no scroll; a listener left waiting
    // would answer some later one.
    if (Math.abs(sent - list.scrollTop) > 1) {
      list.addEventListener("scrollend", () => {
        if (!divider.isConnected || Math.abs(list.scrollTop - sent) > 1) return;
        const settled = target();
        if (Math.abs(settled - list.scrollTop) > 1) list.scrollTo({ top: settled, behavior: "smooth" });
      }, { once: true });
    }
    list.scrollTo({ top, behavior: "smooth" });
  };
  // Opening Unpinned from where it sticks to the bottom of the list, below
  // the project's pinned rows, would add every row out of sight under it.
  // Once the owner renders the open section, the project scrolls to its
  // start instead, as a press on the bar beside the label does.
  const directoryThreadsOpenFromBottomRef = useRef<
    { directoryKey: string; section: DirectoryThreadSection; at: number } | undefined
  >(undefined);
  useLayoutEffect(() => {
    const request = directoryThreadsOpenFromBottomRef.current;
    if (!request) return;
    if (Date.now() - request.at > OPEN_FROM_BOTTOM_TIMEOUT_MS) {
      directoryThreadsOpenFromBottomRef.current = undefined;
      return;
    }
    const divider = sectionDivider(projectHeaders.current.get(request.directoryKey)
      ?.closest(".directory-row"), request.section);
    if (!divider || sectionDividerExpanded(divider) !== "true") return;
    directoryThreadsOpenFromBottomRef.current = undefined;
    scrollToDirectoryThreads(divider);
  });
  // A pointer press on the Unpinned bar beside its label. Only a
  // real press sets it, so keyboard, assistive-technology, and scripted
  // clicks (whatever their `detail` or target) always toggle.
  const directoryDividerBarPressRef = useRef<EventTarget | undefined>(undefined);
  // Projects whose Unpinned section this list opened, from its divider or a
  // reveal. The divider stays while the list lives, even with nothing else
  // to separate, so focus and scroll stay on it. A ref, not state: the
  // divider is already drawn while the section is folded, and the owner's
  // echo of the opened fold is the render that next reads it. State would
  // add a whole-list commit to every first click.
  const unpinnedReopenedKeysRef = useRef<Set<string>>(new Set());
  const handledProjectReveal = useRef<ProjectRevealRequest | undefined>(undefined);
  const [flashedProjectKey, setFlashedProjectKey] = useState<string>();
  useEffect(() => {
    if (flashedProjectKey === undefined) return;
    const timeout = window.setTimeout(
      () => setFlashedProjectKey(undefined),
      PROJECT_REVEAL_FLASH_MS,
    );
    return () => window.clearTimeout(timeout);
  }, [flashedProjectKey]);
  // The blank tail a jump grows so a project near the end can reach the top.
  // Written to the DOM directly, not through state: the jump scrolls in the
  // same frame it grows the tail, and a re-render must not reset it.
  const jumpTailRef = useRef<HTMLDivElement>(null);
  const jumpTailFrame = useRef<number | undefined>(undefined);
  const scheduleJumpTailCheck = useCallback((): void => {
    const list = directoryListRef.current;
    const tail = jumpTailRef.current;
    if (!list || !tail?.style.height || jumpTailFrame.current !== undefined) return;
    // Read the current layout once after a burst of scroll events. A hidden
    // list still owns its spacer and can use it when it becomes visible again.
    jumpTailFrame.current = requestAnimationFrame(() => {
      jumpTailFrame.current = undefined;
      if (directoryListRef.current !== list || jumpTailRef.current !== tail || tail.offsetHeight === 0) return;
      const viewportBottom = list.getBoundingClientRect().bottom;
      if (jumpTailIsOffscreen(tail.getBoundingClientRect().top, viewportBottom)) tail.style.height = "";
    });
  }, []);
  useEffect(() => () => {
    if (jumpTailFrame.current !== undefined) cancelAnimationFrame(jumpTailFrame.current);
    jumpTailFrame.current = undefined;
  }, []);
  // Where the last jump put its project, held until the operator scrolls.
  // The project lands under the selected thread's dock, where its header
  // sticks, and the jump itself can bring that dock or send it away.
  const jumpLandingRef = useRef<
    (JumpLanding & { key: string; scrollTop: number }) | undefined
  >(undefined);
  const landJump = useCallback((key: string, lowered: boolean): boolean => {
    const list = directoryListRef.current;
    const tail = jumpTailRef.current;
    const section = projectHeaders.current.get(key)?.closest(".directory-row");
    if (!list || !tail || !section) return false;
    // A jump lands the section at the top even near the end of the list,
    // growing the tail by what the list is short.
    const tailHeight = tail.offsetHeight;
    const reserve = topDockReserve(list);
    const listBox = list.getBoundingClientRect();
    // Where the content ends, in the list's scroll coordinates: it can end
    // above the viewport's bottom, which `scrollHeight` does not report.
    const contentHeight = tail.getBoundingClientRect().bottom - listBox.top - list.clientTop + list.scrollTop
      + (Number.parseFloat(getComputedStyle(list).paddingBottom) || 0);
    const plan = jumpScrollPlan({
      scrollTop: list.scrollTop,
      blockTop: section.getBoundingClientRect().top - listBox.top,
      scrollHeight: list.scrollHeight,
      clientHeight: list.clientHeight,
      tailHeight,
      topInset: reserve,
      contentHeight: Math.min(list.scrollHeight, contentHeight),
    });
    if (plan.tailHeight !== tailHeight) tail.style.height = `${plan.tailHeight}px`;
    list.scrollTop = plan.scrollTop;
    jumpLandingRef.current = { key, reserve, lowered, scrollTop: list.scrollTop };
    return true;
  }, []);
  // Attached to whichever list element is rendered: the list renders an
  // empty-state paragraph instead while no project has loaded, so the
  // element can arrive, or be replaced, after the first render.
  const jumpRelandAttachedRef = useRef<{ list: HTMLElement; detach: () => void } | undefined>(undefined);
  useEffect(() => {
    const list = directoryListRef.current;
    if (jumpRelandAttachedRef.current?.list === list) return;
    jumpRelandAttachedRef.current?.detach();
    jumpRelandAttachedRef.current = undefined;
    const region = list ? topDockRegionOf(list) : null;
    if (!list || !region) return;
    const release = (): void => {
      if (jumpLandingRef.current) releaseThreadDockHold(region);
      jumpLandingRef.current = undefined;
    };
    const reland = (): void => {
      const landing = jumpLandingRef.current;
      if (!landing) return;
      // Moved since: the operator, or another reveal, has the list now.
      if (Math.abs(list.scrollTop - landing.scrollTop) > 1) {
        release();
        return;
      }
      const next = jumpRelanding(landing, topDockReserve(list));
      if (!next) return;
      if (!landJump(landing.key, next.lowered)) {
        release();
        return;
      }
      // Landing under a dock that arrived can bring the open thread's row
      // out from under the stuck headers by the dock's own measure, which
      // judges it as if the dock were not there; the dock would leave and
      // the jump land again above, and back. Hold the dock where the
      // project landed under it, while the list rests there.
      if (next.reserve > 0) holdThreadDock(region, list.scrollTop);
    };
    const intents = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    region.addEventListener(TOP_DOCK_RESERVE_CHANGE_EVENT, reland);
    for (const type of intents) list.addEventListener(type, release, { passive: true });
    jumpRelandAttachedRef.current = {
      list,
      detach: () => {
        region.removeEventListener(TOP_DOCK_RESERVE_CHANGE_EVENT, reland);
        for (const type of intents) list.removeEventListener(type, release);
      },
    };
  });
  useEffect(() => () => {
    jumpRelandAttachedRef.current?.detach();
    jumpRelandAttachedRef.current = undefined;
  }, []);
  // A selection made after the jump is the operator moving on: the dock
  // leaving for it must not scroll the list under the row just opened.
  // A layout effect, so it runs before the dock's, which announces that.
  useLayoutEffect(() => {
    jumpLandingRef.current = undefined;
  }, [props.selectedItemKey]);

  const pinnedDirectories = useMemo(
    () =>
      visibleDirectories
        .filter(isPinnedDirectory)
        .sort(comparePinnedDirectories),
    [visibleDirectories],
  );
  const pinnedDirectoryKeys = useMemo(
    () => pinnedDirectories.map((directory) => directory.key),
    [pinnedDirectories],
  );
  const unpinnedDirectories = useMemo(
    () => visibleDirectories.filter((directory) => !isPinnedDirectory(directory)),
    [visibleDirectories],
  );
  const directorySelectionOrder = useMemo(
    () =>
      [...pinnedDirectories, ...unpinnedDirectories].map(
        (directory) => directory.key,
      ),
    [pinnedDirectories, unpinnedDirectories],
  );
  const revealSelectedThreadRequest = props.revealSelectedThreadRequest;
  const selectedItemKeyForReveal = props.selectedItemKey;
  const [clickedRow, setClickedRow] = useState<{
    threadKey: string;
    revealRequest: number;
  }>();
  // A row click already has a visible landing. Opening its transcript must
  // not scroll another occurrence, even when selection was already on it.
  // A later thread-only reveal (search, Back/Forward, header) chooses one
  // directory, then one root or descendant occurrence in that directory.
  const preserveClickedPosition = clickedRow?.threadKey === props.selectedItemKey
    && clickedRow?.revealRequest === (revealSelectedThreadRequest ?? 0);
  useEffect(() => {
    if (clickedRow && clickedRow.threadKey !== props.selectedItemKey) {
      setClickedRow(undefined);
    }
  }, [clickedRow, props.selectedItemKey]);
  const selectedThreadDirectorySet = useMemo(
    () => new Set(props.selectedThreadDirectoryKeys),
    [props.selectedThreadDirectoryKeys],
  );
  const revealDirectoryKey = visibleDirectories.find((directory) =>
    selectedThreadDirectorySet.has(directory.key))?.key;
  const setDirectoryThreadsCollapsed = props.onSetDirectoryThreadsCollapsed;
  const setDirectorySettledCollapsed = props.onSetDirectorySettledCollapsed;
  const setDirectorySnoozedCollapsed = props.onSetDirectorySnoozedCollapsed;
  // Settled takes no work, so an open section the user has scrolled away
  // from folds itself after a while, saved like a click on its divider.
  const openSettledKeys = useMemo(
    () => visibleDirectories
      .filter((directory) => directory.settledCollapsed === false)
      .map((directory) => directory.key),
    [visibleDirectories],
  );
  useSettledAutoFold({
    listRef: directoryListRef,
    openKeys: openSettledKeys,
    settledSection: (key) => {
      const divider = sectionDivider(projectHeaders.current.get(key)?.closest(".directory-row"), "settled");
      if (!divider || sectionDividerExpanded(divider) !== "true") return null;
      return settledSectionOf(divider);
    },
    ...(props.openArchiveSettledMenuDirectoryKey !== undefined
      ? { engagedKey: props.openArchiveSettledMenuDirectoryKey }
      : {}),
    fold: (key) => {
      const directory = visibleDirectories.find((candidate) => candidate.key === key);
      if (directory) void setDirectorySettledCollapsed?.(directory, true);
    },
  });
  // Rows this lens is still waiting on. A reveal opens the selected row's
  // directory and re-anchors its root range, which puts reads in flight for
  // pages that were never demanded while it was closed. Those pages land in a
  // LATER commit and insert rows ABOVE the selected row. ThreadRow's reveal is
  // one-shot — it scrolls when the row first renders active, and once more on
  // the next animation frame — so a request handed to the rows while one of
  // these reads is outstanding aims both of those scrolls at a position the
  // row is about to lose, and nothing scrolls again.
  //
  // Every visible directory counts, not only the selected row's: the sections
  // share one `.directory-list` scroll container, so a page landing in the one
  // above moves the row exactly the same way.
  //
  // `presentationReady` answers the first half — every page this lens demands
  // has arrived — but it stays true through a re-read of a page already held,
  // which is exactly what the reveal's own `rebaseline` is. So the in-flight
  // reads are checked too.
  const pagedNavigation = props.pagedNavigation;
  const revealPagesInFlight = useMemo(
    () => {
      if (!pagedNavigation) {
        return false;
      }
      return !pagedNavigation.presentationReady
        || visibleDirectories.some((directory) =>
          Boolean(pagedNavigation.resources.get(`directory:${directory.key}`)?.loading)
          || Boolean(pagedNavigation.resources.get(`directory-pins:${directory.key}`)?.loading)
          || Boolean(pagedNavigation.resources.get(`directory-snoozed:${directory.key}`)?.loading)
          || Boolean(pagedNavigation.resources.get(`directory-settled:${directory.key}`)?.loading),
        );
    },
    [pagedNavigation, visibleDirectories],
  );
  // A ProjectIndex jump needs the directory index and initial pages for
  // projects at or above the target so scrollTop lands accurately.
  const { projectReveal, onProjectRevealComplete } = props;
  const jumpWait = useMemo(
    () => {
      if (!projectReveal?.jump || !pagedNavigation) return undefined;
      const resources = pagedNavigation.resources;
      const indexState = resources.get("directory-index")?.state;
      if (!indexState?.page && !indexState?.error) {
        return "directory-index";
      }
      const targetIndex = directorySelectionOrder.indexOf(projectReveal.key);
      for (let index = 0; index <= targetIndex; index++) {
        const key = directorySelectionOrder[index];
        const unpinned = resources.get(`directory:${key}`)?.state;
        const pinned = resources.get(`directory-pins:${key}`)?.state;
        const snoozed = resources.get(`directory-snoozed:${key}`)?.state;
        const settled = resources.get(`directory-settled:${key}`)?.state;
        if ((unpinned && !unpinned.page && !unpinned.error)
          || (pinned && !pinned.page && !pinned.error)
          || (snoozed && !snoozed.page && !snoozed.error)
          || (settled && !settled.page && !settled.error)) return "project-pages";
      }
      return undefined;
    },
    [directorySelectionOrder, pagedNavigation, projectReveal],
  );
  const jumpTimingRef = useRef<{
    request: ProjectRevealRequest;
    startedAt: number;
    waitedForDirectoryIndex: boolean;
    waitedForPages: boolean;
  } | undefined>(undefined);
  useEffect(() => {
    const request = projectReveal;
    if (!request || handledProjectReveal.current === request
      || (!request.jump && selectedItemKeyForReveal !== (
        request.selectedThreadKey ?? buildLaunchpadSelectionKey(request.key)
      ))) return;
    if (request.jump && jumpTimingRef.current?.request !== request) {
      jumpTimingRef.current = {
        request,
        startedAt: performance.now(),
        waitedForDirectoryIndex: false,
        waitedForPages: false,
      };
    }
    const timing = jumpTimingRef.current;
    if (request.jump && timing?.request === request) {
      if (jumpWait === "directory-index") timing.waitedForDirectoryIndex = true;
      if (jumpWait === "project-pages") timing.waitedForPages = true;
    }
    const header = projectHeaders.current.get(request.key);
    if (!header) return;
    if (expandedByKey[request.key] !== true) {
      setExpandedByKey((current) => ({ ...current, [request.key]: true }));
      return;
    }
    // Loaded threads provide the scroll extent below the header and can
    // shift it when another expanded directory above finishes loading.
    if (request.jump ? jumpWait : revealPagesInFlight) return;
    const frame = requestAnimationFrame(() => {
      // The header is sticky: its visual top may already be at the viewport
      // edge while the project's threads are scrolled out above it. Reveal the
      // section's normal-flow start.
      const section = header.closest(".directory-row");
      jumpLandingRef.current = undefined;
      // The operator moved on from any press: it must not follow the dock
      // this move brings and scroll the project away again.
      releaseDisclosurePress();
      if (!(request.jump && landJump(request.key, false))) {
        section?.scrollIntoView?.({ block: "start" });
      }
      if (request.selectedThreadKey) {
        // Then bring the thread the reveal came from to the nearest edge.
        // The header is sticky, so it stays on screen wherever the section
        // scrolls to; when the project is too long for both, the row wins.
        // The summary carries `.thread-row.is-selected` too, when the
        // project itself is selected, so it is excluded by name.
        section
          ?.querySelector(".thread-row.is-selected:not(.directory-row__summary)")
          ?.scrollIntoView?.({ block: "nearest" });
        setFlashedProjectKey(request.key);
      }
      if (request.jump) {
        setFlashedProjectKey(request.key);
        const timing = jumpTimingRef.current;
        if (timing?.request === request) {
          const elapsedMs = Math.round(performance.now() - timing.startedAt);
          if (elapsedMs >= 1_000) {
            void getDesktopApi()
              ?.logRendererDiagnostic?.({
                level: "warn",
                message: "project index jump delayed",
                details: {
                  elapsedMs,
                  waitedForDirectoryIndex: timing.waitedForDirectoryIndex,
                  waitedForPages: timing.waitedForPages,
                },
              })
              ?.catch(() => undefined);
          }
          jumpTimingRef.current = undefined;
        }
      }
      handledProjectReveal.current = request;
      onProjectRevealComplete?.();
    });
    return () => cancelAnimationFrame(frame);
  }, [projectReveal, onProjectRevealComplete, selectedItemKeyForReveal, visibleDirectories, expandedByKey, setExpandedByKey, jumpWait, revealPagesInFlight, landJump, releaseDisclosurePress]);

  // Released monotonically: once the rows have been handed a request it is
  // never taken back. ThreadRow re-runs its scroll on EVERY change of the
  // request it is given, so a gate that reopened and closed with each later
  // read would drag the sidebar back to the selected row on every navigation
  // refresh — and a close landing inside ThreadRow's pending animation frame
  // would cancel it through the effect cleanup, losing the completion the ⌘K
  // peek waits on to restore a deliberately hidden sidebar.
  const [releasedRevealRequest, setReleasedRevealRequest] = useState(0);
  useEffect(() => {
    const request = revealSelectedThreadRequest ?? 0;
    if (request <= releasedRevealRequest || revealPagesInFlight) {
      return;
    }
    setReleasedRevealRequest(request);
  }, [releasedRevealRequest, revealPagesInFlight, revealSelectedThreadRequest]);
  const rowRevealSelectedThreadRequest =
    (revealSelectedThreadRequest ?? 0) <= releasedRevealRequest
      ? revealSelectedThreadRequest
      : 0;

  const reorderDirectoryPins = (nextKeys: string[], move?: NavigationRelativePinMove): void => {
    if (move) void props.onReorderDirectoryPins?.(nextKeys, move);
  };

  const movePinnedDirectoryByKeyboard = (
    directory: NavigationDirectorySummary,
    direction: "up" | "down",
  ): void => {
    const currentIndex = pinnedDirectoryKeys.indexOf(directory.key);
    if (currentIndex === -1) return;

    const targetIndex = direction === "up" ? currentIndex - 1 : currentIndex + 1;
    const targetKey = pinnedDirectoryKeys[targetIndex];
    reorderDirectoryPins(
      targetKey ? moveDirectoryKey(
        pinnedDirectoryKeys,
        directory.key,
        targetKey,
        direction === "up" ? "before" : "after",
      ) : [],
      { key: directory.key, direction },
    );
  };

  /**
   * Drag a project header to reorder the pinned projects, pin one, or unpin
   * one. With nothing pinned, the held header opens a ghost Pin slot above
   * the projects, as a pin drag opens Keep at top, and only a drop inside
   * that slot pins. While the card is held the lens folds to one line per project
   * (`.is-folding-directories`), so the drop is a choice between folders, not
   * a scroll past every expanded thread list. The fold is a class on the list,
   * not a disclosure change: each project's open state, pages and React tree
   * are untouched, and release takes the class off.
   */
  const beginDirectoryDrag = (
    event: ReactPointerEvent<HTMLDivElement>,
    directory: NavigationDirectorySummary,
  ): void => {
    const list = directoryListRef.current;
    const header = event.currentTarget;
    const section = header.closest<HTMLElement>(".directory-row");
    if (event.button !== 0 || !list || !section || !props.onReorderDirectoryPins) return;
    directoryDragDisposeRef.current?.();
    const scrollElement = header.closest<HTMLElement>(".sidebar-list--dense") ?? undefined;
    const sourcePinned = pinnedDirectoryKeys.includes(directory.key);
    const orderBeforeDrag = pinnedDirectoryKeys;
    const offersPinSlot = !sourcePinned && orderBeforeDrag.length === 0;
    let scrollTopBeforeLift: number | undefined;

    const resolveTarget = (point: Point): PointerReorderTarget<DirectoryDrop> | undefined => {
      const bounds = list.getBoundingClientRect();
      if (point.x < bounds.left || point.x > bounds.right || point.y < bounds.top || point.y > bounds.bottom) {
        return undefined;
      }
      const rows = new Map<string, HTMLElement>();
      const items: DirectoryDropBox[] = [];
      for (const row of list.querySelectorAll<HTMLElement>(".directory-row[data-directory-pinned=\"true\"]")) {
        const key = row.dataset.directoryKey ?? "";
        const rect = row.getBoundingClientRect();
        rows.set(key, row);
        items.push({ key, top: rect.top, bottom: rect.bottom, pinned: true });
      }
      const divider = directoryDividerRef.current;
      const slot = offersPinSlot ? directoryPinSlotRef.current : null;
      const dividerRect = divider?.getBoundingClientRect();
      const slotRect = slot?.getBoundingClientRect();
      // The rules the project index uses too (`resolveDirectoryDrop`).
      const hit = resolveDirectoryDrop({
        y: point.y,
        source: { key: directory.key, pinned: sourcePinned },
        items,
        ...(dividerRect ? { seam: { top: dividerRect.top, bottom: dividerRect.bottom } } : {}),
        ...(slotRect ? { pinSlot: { top: slotRect.top, bottom: slotRect.bottom } } : {}),
      });
      if (hit === undefined) return undefined;
      if (hit.kind === "line") {
        const anchor = rows.get(hit.anchorKey);
        if (anchor === undefined) return undefined;
        return {
          element: anchor,
          key: `directory:${hit.anchorKey}`,
          position: hit.position,
          ...(hit.label ? { label: hit.label } : {}),
          value: hit.drop,
        };
      }
      const element = hit.kind === "seam" ? divider : slot;
      if (!element) return undefined;
      return { element, key: hit.kind === "seam" ? "directories:unpin" : "directories:pin", label: hit.label, value: hit.drop };
    };

    directoryDragDisposeRef.current = beginPointerReorderDrag({
      event,
      sourceElement: section,
      previewSource: header,
      compactPreview: true,
      clickSuppressionRoot: list,
      scrollElement,
      dropIndicator: directoryDropIndicator,
      resolveTarget,
      onLift: () => {
        // Keep the held header where the pointer is: scroll by however far
        // folding the threads above it moved it.
        const before = header.getBoundingClientRect().top;
        scrollTopBeforeLift = scrollElement?.scrollTop;
        list.classList.add("is-folding-directories");
        if (scrollElement) scrollElement.scrollTop += header.getBoundingClientRect().top - before;
        // After the fold, so its scroll correction cannot push the slot out
        // of view. The slot must be in the DOM before the first hit test.
        if (offersPinSlot) flushSync(() => setDirectoryPinSlotOpen(true));
      },
      onSettle: (dropped) => {
        // A drop keeps the folder it landed beside where it was on screen; a
        // cancel goes back to where the drag began.
        const anchor = dropped?.element;
        const anchorTop = anchor?.getBoundingClientRect().top;
        list.classList.remove("is-folding-directories");
        if (offersPinSlot) setDirectoryPinSlotOpen(false);
        if (!scrollElement) return;
        if (anchor && anchorTop !== undefined) {
          scrollElement.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
        } else if (scrollTopBeforeLift !== undefined) {
          scrollElement.scrollTop = scrollTopBeforeLift;
        }
      },
      onDrop: ({ value }) => {
        void applyDirectoryDrop({
          directory,
          drop: value,
          pinnedKeys: orderBeforeDrag,
          setPin: props.onSetDirectoryPin,
          reorderPins: props.onReorderDirectoryPins,
        });
      },
    });
  };

  const isAdmittedDirectoryRoot = (directory: NavigationDirectorySummary, threadKey: string): boolean => {
    const entries = [
      ...(props.pagedNavigation?.resources.get(`directory-pins:${directory.key}`)?.state.page?.entries ?? []),
      ...(props.pagedNavigation?.resources.get(`directory:${directory.key}`)?.state.page?.entries ?? []),
      ...(props.pagedNavigation?.resources.get(`directory-settled:${directory.key}`)?.state.page?.entries ?? []),
    ];
    if (entries.some((entry) => entry.placement.kind === "root" && navigationThreadSelectionKey(entry.row.ref) === threadKey)) {
      return true;
    }
    // Presentation also admits an off-page selected root through its exact
    // query. Its selection directory is authoritative for viewer mounts too.
    const selected = props.pagedNavigation?.resources.get("selected-viewer-mount")?.state.page
      ?? props.pagedNavigation?.resources.get("selected-context")?.state.page;
    const selectedRoot = selected?.entries.find((entry) => entry.placement.kind === "root");
    return selected?.selectionDirectory?.key === directory.key
      && Boolean(selectedRoot && navigationThreadSelectionKey(selectedRoot.row.ref) === threadKey);
  };

  // Membership comes from the directory query; mounted remote checkout paths
  // can differ from the viewer's directory, and compact row metadata need not
  // enumerate every linked directory. The owner revalidates the move.
  const buildDirectoryPinnedKeys = (
    directory: NavigationDirectorySummary,
  ): string[] =>
    pinnedThreadKeys.filter((threadKey) =>
      isAdmittedDirectoryRoot(directory, threadKey),
    );

  const directoryPinScope = (directory: NavigationDirectorySummary): ThreadPinScope => ({
    key: directory.key,
    admitsRoot: (threadKey) => isAdmittedDirectoryRoot(directory, threadKey),
    pinnedKeys: () => buildDirectoryPinnedKeys(directory),
  });

  useEffect(() => {
    const selectedItemKey = props.selectedItemKey;
    if (!selectedItemKey) {
      previousSelectedItemKeyRef.current = undefined;
      return;
    }
    if (preserveClickedPosition) {
      previousSelectedItemKeyRef.current = selectedItemKey;
      return;
    }
    const matchingDirectory = visibleDirectories.find(
      (directory) =>
        selectedItemKey === buildLaunchpadSelectionKey(directory.key) ||
        selectedStartingDirectoryKeys.has(directory.key) ||
        selectedThreadDirectorySet.has(directory.key),
    );
    if (!matchingDirectory) {
      return;
    }

    const previousSelectedItemKey = previousSelectedItemKeyRef.current;
    const selectedItemKeyChanged = selectedItemKey !== previousSelectedItemKey;
    previousSelectedItemKeyRef.current = selectedItemKey;

    // Preserve explicit user collapse across unrelated directory snapshot
    // changes, but allow a newly selected item (for example Back/Forward
    // navigation to a hidden thread) to reopen its containing directory for
    // reveal. Only mark a selected key as consumed after a matching directory
    // exists; showThread() can set selection before the refreshed directory
    // snapshot includes the thread.
    //
    // Ask this question of the disclosure the render already holds, before
    // dispatching. The effect re-runs on EVERY render whenever `directories`
    // arrives with a new identity — which is what the hover-stable sidebar
    // snapshot produces while the pointer rests on a row, and what a lens
    // expansion produces on every page that lands. An updater that answers
    // "nothing to do" still has to be dispatched to say so, and React counts
    // the dispatch, not the state it returns: once any other update is pending
    // on this window's fiber the eager bail-out cannot apply, so the no-op
    // schedules a real update from inside the commit phase. Fifty consecutive
    // commits carrying one is what React stops with "Maximum update depth
    // exceeded", which took the whole sidebar down through its error boundary.
    //
    // `expandedByKey` can lag a dispatch made earlier in the same batch, so
    // the updater asks the same question of committed state and stays the
    // authority; the pre-check only decides whether the dispatch is worth
    // making.
    const revealsDirectory = (disclosure: Readonly<Record<string, boolean>>): boolean =>
      disclosure[matchingDirectory.key] !== true
      && (disclosure[matchingDirectory.key] === undefined || selectedItemKeyChanged);

    if (!revealsDirectory(expandedByKey)) {
      return;
    }

    setExpandedByKey((current) => revealsDirectory(current)
      ? { ...current, [matchingDirectory.key]: true }
      : current);
  }, [expandedByKey, preserveClickedPosition, previousSelectedItemKeyRef, setExpandedByKey, visibleDirectories, props.selectedItemKey, selectedThreadDirectorySet, selectedStartingDirectoryKeys]);

  useEffect(() => {
    const request = revealSelectedThreadRequest ?? 0;
    const selectedItemKey = selectedItemKeyForReveal;
    if (request <= handledRevealRequestRef.current || !selectedItemKey) {
      return;
    }

    const matchingDirectory = visibleDirectories.find(
      (directory) =>
        selectedItemKey === buildLaunchpadSelectionKey(directory.key) ||
        selectedThreadDirectorySet.has(directory.key),
    );
    if (!matchingDirectory) {
      // showThread() can select before a refreshed navigation snapshot adds
      // the thread to its directory. Leave the request pending until the
      // matching directory exists instead of consuming it as a no-op.
      return;
    }
    const selectedResource = props.pagedNavigation?.resources.get("selected-viewer-mount")
      ?? props.pagedNavigation?.resources.get("selected-context");
    const selectedQuery = selectedResource?.state.request.query;
    const selectedPage = selectedResource?.state.page;
    // Selection and directory ranges hydrate independently. Only the exact
    // owner query knows the root; partial loaded summaries cannot establish
    // ancestry or whether a child belongs to a root-only directory query.
    if (selectedQuery?.kind !== "exact" || !selectedQuery.identities.some((ref) =>
      navigationThreadSelectionKey(ref) === selectedItemKey)) return;
    const rootEntry = selectedPage?.entries.find((entry) => entry.placement.kind === "root");
    if (!rootEntry) return;
    handledRevealRequestRef.current = request;
    // An already-open directory needs no write here either; see the selection
    // effect above for what a no-op disclosure write costs.
    setExpandedByKey((current) => current[matchingDirectory.key] === true
      ? current
      : { ...current, [matchingDirectory.key]: true });
    const settled = rootEntry.row.settledAt !== undefined && rootEntry.row.pinnedRank === undefined;
    const snoozed = !settled && isThreadSnoozed(rootEntry.row, props.snoozeClockNow ?? Date.now());
    if (!settled && !snoozed && rootEntry.row.pinnedRank !== undefined) return;

    // The selected child is rendered with its top-level ancestor. Reveal that
    // ancestor through its own section's disclosure and owner page.
    // ThreadRow scrolls the selected child into view after that page arrives.
    if (settled) {
      if (matchingDirectory.settledCollapsed !== false) {
        void setDirectorySettledCollapsed?.(matchingDirectory, false);
      }
    } else if (snoozed) {
      if (matchingDirectory.snoozedCollapsed !== false) {
        void setDirectorySnoozedCollapsed?.(matchingDirectory, false);
      }
    } else if (matchingDirectory.directoryThreadsCollapsed === true) {
      // Opened for the reveal, the section keeps its divider as it would
      // after a click on it: rows must not move while the row scrolls in.
      unpinnedReopenedKeysRef.current.add(matchingDirectory.key);
      void setDirectoryThreadsCollapsed?.(matchingDirectory, false);
    }

    // Reveal the exact ancestor at an explicit owner cursor anchor.
    const resourceId = `${settled ? "directory-settled" : snoozed ? "directory-snoozed" : "directory"}:${matchingDirectory.key}`;
    void props.pagedNavigation?.rebaseline(resourceId, { kind: "thread", ref: rootEntry.row.ref });

  }, [
    handledRevealRequestRef,
    setExpandedByKey,
    revealSelectedThreadRequest,
    selectedItemKeyForReveal,
    selectedThreadDirectorySet,
    props.pagedNavigation,
    props.snoozeClockNow,
    setDirectorySettledCollapsed,
    setDirectorySnoozedCollapsed,
    setDirectoryThreadsCollapsed,
    threadsByKey,
    visibleDirectories,
  ]);

  /**
   * Filled by `renderDirectoryRow` below, during this render, and read by the
   * four stable row handlers under it — which run from events, so they always
   * see the map the last committed render finished filling.
   */
  const rowContextByDirectoryKey = new Map<string, DirectoryRowContext>();
  const rowContext = (row: ThreadRowRef): DirectoryRowContext | undefined =>
    row.directoryKey
      ? rowContextByDirectoryKey.get(row.directoryKey)
      : undefined;
  const selectThread = useEventCallback(
    (
      thread: NavigationThreadSummary,
      event: MouseEvent<HTMLElement>,
      row: ThreadRowRef,
    ) => {
      // The map follows rendered project order and contains only visible rows.
      const selectionOrder = [...rowContextByDirectoryKey.values()]
        .flatMap((context) => context.selectionOrder.map((threadKey) => ({
          directoryKey: context.directory.key, threadKey,
        })));
      if (!event.metaKey && !event.shiftKey) {
        setClickedRow({ threadKey: row.threadKey, revealRequest: revealSelectedThreadRequest ?? 0 });
      }
      props.onSelectThread(thread, event, selectionOrder, row);
    },
  );
  const pointerDownThread = useEventCallback(
    (event: ReactPointerEvent<HTMLDivElement>, row: ThreadRowRef) => {
      const context = rowContext(row);
      if (!context) {
        return;
      }
      pinOrdering.beginPointerDrag(
        event,
        directoryPinScope(context.directory),
        row.threadKey,
        row.pinned,
      );
    },
  );
  const movePinnedThread = useEventCallback(
    (
      thread: NavigationThreadSummary,
      direction: "up" | "down",
      row: ThreadRowRef,
    ) => {
      const context = rowContext(row);
      if (!context) {
        return;
      }
      pinOrdering.movePinnedThreadByKeyboard(thread, direction);
    },
  );
  const canSetSubthreadsCollapsed = Boolean(props.onSetSubthreadsCollapsed);
  const subthreadDraftParentKeys = useMemo(() => new Set((props.startingThreads ?? [])
    .filter(isSubthreadLaunchpadDraft).map((draft) => draft.parentThreadKey)), [props.startingThreads]);
  const toggleSubthreads = useEventCallback((thread: NavigationThreadSummary) => {
    void props.onSetSubthreadsCollapsed?.(
      thread,
      !isSubthreadSectionCollapsed(thread),
    );
  });

  // A starting thread with no loaded project still needs its row: an empty
  // index is exactly when navigation shows this lens for the first thread.
  if (visibleDirectories.length === 0 && startingThreadsWithoutProject.length === 0) {
    return (
      <>
        <p className="sidebar-empty">{props.emptyLabel ?? "No directory-linked threads."}</p>
        {props.footer}
      </>
    );
  }

  /**
   * Render a single directory row. Extracted so the pinned and
   * unpinned sections can render the same row markup. The drag
   * handlers attach to `.directory-row__header` only when this is a
   * pinnable entry (see `isPinnableDirectoryKind`) AND directory
   * pinning is enabled (both props provided). Mirrors RecentsList's
   * pinned-vs-unpinned `draggable` toggling. See plan
   * 2026-05-09-002 Unit K.
   */
  const openFederationTargetMenu = (
    directory: NavigationDirectorySummary,
    event: MouseEvent<HTMLButtonElement>,
  ): void => {
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    // `x` is the button's RIGHT edge; the sidebar right-aligns the card to it
    // once the card has been measured. The card's width is a range
    // (220–320px), so subtracting a guess here would misplace it on the wider
    // end.
    props.onOpenFederationTargetMenu?.(directory, {
      x: rect.right,
      y: rect.bottom + 4,
      anchorTop: rect.top,
      anchorLeft: rect.left,
      anchorRight: rect.right,
    });
  };

  const placedStartingThreadKeys = new Set<string>();
  const renderDirectoryRow = (
    directory: NavigationDirectorySummary,
  ): ReactElement => {
    const directoryUnconfigured =
      directory.localAvailability === "unconfigured";
    // A project only a peer has checked out has no local launchpad, but the
    // peer can still take a new thread in it. Its "+" opens the machine menu.
    const remoteLaunchOnly =
      directoryUnconfigured && Boolean(props.onOpenFederationTargetMenu);
    const hasLaunchCluster = !directoryUnconfigured || remoteLaunchOnly;
    const unconfiguredTooltip = remoteLaunchOnly
      ? "This project isn't set up on this machine. Use + to start a thread on a machine that has it, or Add Directory to connect it here."
      : "This project directory isn't configured on this instance. Use Add Directory to connect it.";
    const directoryPinned = isPinnedDirectory(directory);
    const projectCardRef = props.projectCardRef;
    // With no pins, a held folder offers the ghost Pin slot.
    const directoryDraggable =
      directoryDragEnabled && isPinnableDirectoryKind(directory);
    const selectedLaunchpad =
      props.selectedItemKey === buildLaunchpadSelectionKey(directory.key);
    const selectedDirectory = selectedLaunchpad || Boolean(
      props.selectedDirectoryKeys?.has(directory.key),
    );
    const selectedThreadInDirectory = selectedThreadDirectorySet.has(directory.key);
    const threadFilter = props.threadFilter;
    const expanded = threadFilter?.openKeys
      ? threadFilter.openKeys.has(directory.key)
      : expandedByKey[directory.key] ??
        (selectedLaunchpad || selectedThreadInDirectory || selectedStartingDirectoryKeys.has(directory.key));
    const { local: activeThreadCount, remote: remoteActiveThreadCount } =
      splitProjectTurnCounts(directory.counts, isFederationViewerWindow());
    const activeThreadLabel = remoteActiveThreadCount > 0
      ? formatLocalActiveThreadCount(activeThreadCount) : formatActiveThreadCount(activeThreadCount);
    const reviewThreadCount = directory.counts?.review ?? 0;
    const visibleThreadCount = directory.counts?.total ?? 0;
    const pinResourceId = `directory-pins:${directory.key}`;
    const pinResource = props.pagedNavigation?.resources.get(pinResourceId);
    const rootResourceId = `directory:${directory.key}`;
    const rootResource = props.pagedNavigation?.resources.get(rootResourceId);
    const snoozedResourceId = `directory-snoozed:${directory.key}`;
    const snoozedResource = props.pagedNavigation?.resources.get(snoozedResourceId);
    const settledResourceId = `directory-settled:${directory.key}`;
    const settledResource = props.pagedNavigation?.resources.get(settledResourceId);
    const forgeActivityPaused = directory.forgeAutomation?.paused === true;
    // A placeholder's menu holds its peer project's Forge Automation only
    // while that peer can take the change.
    const forgeAutomationMenuAvailable = !directoryUnconfigured
      || props.placeholderOffersDirectoryContextMenu?.(directory) === true;
    const directoryDisplayLabel = formatDirectoryDisplayLabel(directory) ?? directory.label;
    // WCAG 2.5.3 (Label in Name): after the label, the name repeats what the
    // header shows, in the order it shows it, before saying what each part
    // means. A speech-input user saying "click PwrAgent 2 1" then reaches it.
    // The comma after the label keeps a count-free project's name unchanged.
    const directoryShownStatus = [
      forgeActivityPaused ? "Paused" : undefined,
      activeThreadCount > 0 ? String(activeThreadCount) : undefined,
      remoteActiveThreadCount > 0 ? String(remoteActiveThreadCount) : undefined,
      reviewThreadCount > 0 ? String(reviewThreadCount) : undefined,
    ]
      .filter((part): part is string => Boolean(part))
      .join(" ");
    const directorySummaryLabel = [
      directoryDisplayLabel,
      directoryShownStatus || undefined,
      directoryUnconfigured ? "not configured on this instance" : undefined,
      forgeActivityPaused ? "forge activity paused" : undefined,
      activeThreadCount > 0 ? activeThreadLabel : undefined,
      remoteActiveThreadCount > 0 ? formatRemoteActiveThreadCount(remoteActiveThreadCount) : undefined,
      reviewThreadCount > 0 ? formatReviewThreadCount(reviewThreadCount) : undefined,
    ]
      .filter((label): label is string => Boolean(label))
      .join(", ");
    const expandedThreadModel = !expanded ? EMPTY_EXPANDED_DIRECTORY_THREAD_MODEL
      : threadFilter ? buildFilteredDirectoryPresentation({ directory, presentationOrder: props.presentationOrder,
        resources: props.pagedNavigation?.resources ?? new Map(), threadsByKey, matches: threadFilter.matches })
      : buildPagedDirectoryPresentation({ directory, selectionAncestry: props.pagedNavigation?.selectionAncestry, presentationOrder: props.presentationOrder, resources: props.pagedNavigation?.resources ?? new Map(), threadsByKey, children: presentedChildren ?? pagedChildren, now: props.snoozeClockNow });
    const { childThreadsByParentKey, ownerChildOrder, ordinaryChildCounts } = expandedThreadModel;
    // One tray per top-level row, holding its whole descendant subtree in
    // depth-first order. The owner keys each child under its *true* parent, so
    // a grandchild is filed under a row that is itself a child; rendering only
    // direct children would silently drop it from the lens.
    const roots = [
      ...expandedThreadModel.directoryPinnedThreads,
      ...expandedThreadModel.selectedUnpinnedThreads,
      ...expandedThreadModel.unpinnedThreads,
      ...expandedThreadModel.selectedSnoozedThreads,
      ...expandedThreadModel.snoozedThreads,
      ...expandedThreadModel.selectedSettledThreads,
      ...expandedThreadModel.settledThreads,
    ];
    // A tray row folds its own sub-threads only where it draws a chevron:
    // folding behind a missing control would strand the rows it hides.
    const subthreadCountOf = (thread: NavigationThreadSummary): number =>
      ordinaryChildCounts.get(threadSummaryIdentityKey(thread)) ?? ordinaryChildCountOf(thread);
    const trays = readDirectoryTrays(directory.key, {
      children: childThreadsByParentKey, owners: roots, ownerChildOrder, threadsByKey,
      options: {
        draftParentKeys: subthreadDraftParentKeys,
        isCollapsed: (thread) =>
          isSubthreadSectionCollapsed(thread)
          && subthreadCountOf(thread) > 0
          && canFoldSubthreads(thread, canSetSubthreadsCollapsed),
      },
    });
    const selectedRoot = roots.find((thread) => threadSummaryIdentityKey(thread) === props.selectedItemKey);
    const selectedTrayRoot = selectedRoot || !props.selectedItemKey ? undefined : roots.find((thread) =>
      trays.hasInSubtree(threadSummaryIdentityKey(thread), props.selectedItemKey!));
    const revealThreadRowKey = !preserveClickedPosition && directory.key === revealDirectoryKey
      && props.selectedItemKey && (selectedRoot || selectedTrayRoot)
      ? threadRowInstanceKey({
          directoryKey: directory.key,
          threadKey: props.selectedItemKey,
          parentThreadKey: selectedTrayRoot ? threadSummaryIdentityKey(selectedTrayRoot) : undefined,
        })
      : null;
    const renderStaticSubthreads = (parent: NavigationPresentedThread): ReactElement | null => {
      const parentKey = threadSummaryIdentityKey(parent);
      // Already depth-first ordered by the tray. Re-sorting here by this row's
      // `subthreadOrder` would rank its grandchildren as unlisted and scatter
      // them away from the sub-threads that own them.
      const subthreadsCollapsed = isSubthreadSectionCollapsed(parent);
      // A folded tray with no draft cannot render descendants. Keep only its
      // topology until a selection, disclosure or draft actually needs rows.
      const startingSubthreads = startingSubthreadsByTray.get(parentKey) ?? [];
      const children = subthreadsCollapsed && startingSubthreads.length === 0 ? [] : trays.subtree(parentKey);
      const directChildKeys = trays.directChildKeys(parentKey);
      const hasParentNativeSubAgents = hasNativeSubAgents(parent);
      const trayEntries = interleaveStartingSubthreads({
        trayKey: parentKey,
        subtree: children,
        depthOf: trays.depth,
        creations: startingSubthreads,
      });
      // A starting child opens its tray: the created thread does the same when
      // it lands, so the row is already where it will be.
      const startsSubthread = trayEntries.length > children.length;
      const content = subthreadTrayContent({
        ordinaryChildCount: getSubthreadDisclosureCount(parent, children.length, ordinaryChildCounts.get(parentKey)),
        hasNativeSubAgents: hasParentNativeSubAgents,
        collapsed: subthreadsCollapsed,
        startsSubthread,
      });
      if (!content.drawn) {
        return null;
      }
      // The child tray is a user-ordered section (subthreadOrder). Its
      // direct children reorder with `useSubthreadReorderDrag`, the same
      // pointer drag RecentsList uses.
      const directChildKeySet = new Set(directChildKeys);
      // Any row in the tray drags to nest it under another row, a sole
      // child or a grandchild too; only direct children also reorder.
      const groupable = threadSupportsFederationCapability(parent, "thread_grouping");
      const draggable = (childKey: string) => groupable
        && (Boolean(props.onNestThread)
          || (directChildKeySet.has(childKey) && directChildKeys.length > 1 && Boolean(props.onUpdateSubthreadOrder)));
      return (
        // `listitem` box because this list is a SIBLING of its parent row
        // rather than a child of it: `renderStaticSubthreads` is called from a
        // Fragment beside <ThreadRow/>, which renders no DOM node, so the
        // sublist lands directly inside `.directory-row__threads`. A bare
        // `role="list"` there fails `aria-required-children` — list owns only
        // listitem. This is the `<li><ul>...</ul></li>` shape.
        <div className="directory-row__threads-slot" role="listitem">
          {/* A folded tray, or one with only sub-agents, holds no thread rows. */}
          <div className="subthread-list subthread-list--compact" role="list" aria-label={`${content.childRows ? "Sub-threads" : "Sub-agents"} of ${parent.title}`} data-subthread-tray={parentKey}>
            {/* The parent's own workers lead its tray. Trailing them after every
                child read as the last child's workers and buried them under a
                long child list. */}
            {hasParentNativeSubAgents ? (
              <NativeSubAgentsDisclosure compact thread={parent} />
            ) : null}
            {content.childRows ? trayEntries.flatMap((entry) => {
              if (entry.kind === "starting") {
                return [
                  <PendingThreadRow
                    key={`${directory.key}:${entry.creation.selectionKey}`}
                    compact
                    entry={entry.creation}
                    locationMode="kind"
                    nestedDepth={entry.depth}
                    selected={startingThreadIsSelected(entry.creation, props.selectedItemKey)}
                    onOpenSubthreadDraftContextMenu={props.onOpenSubthreadDraftContextMenu}
                    onSelect={props.onSelectStartingThread}
                  />,
                ];
              }
              const child = entry.thread;
              const childKey = threadSummaryIdentityKey(child);
              // A sub-thread with its own sub-threads folds them, as a
              // top-level row does. Native workers keep their own disclosure.
              const childSubthreadCount = subthreadCountOf(child);
              // A row plus its own worker group, as siblings of this list. A
              // wrapping element would break the tray's flat list semantics.
              return [
              <ThreadRow
                key={`${directory.key}:${childKey}`}
                approvalRequestThreadKeys={props.approvalRequestThreadKeys}
                terminalThreadKeys={props.terminalThreadKeys}
                inputRequestThreadKeys={props.inputRequestThreadKeys}
                queuedMessageThreadKeys={props.queuedMessageThreadKeys}
                hasUnsentDraft={props.draftThreadKeys?.[childKey] === true}
                composerSourceThreadKey={props.composerSourceThreadKey}
                actionsMenuOpen={childKey === props.actionsMenuThreadKey}
                renaming={isRenamingRow(props.renamingRow, childKey, directory.key)}
                onRequestRename={props.onRequestRenameThread}
                onCommitRename={props.onCommitRenameThread}
                compact
                directoryKey={directory.key}
                parentThreadKey={parentKey}
                revealThreadRowKey={revealThreadRowKey}
                pointerDraggable={draggable(childKey)}
                includeLinkedDirectories
                linkedDirectoryMode={getDirectoryRowLinkedDirectoryMode(child)}
                nested
                nestedDepth={trays.depth(childKey)}
                revealSelectedThreadRequest={rowRevealSelectedThreadRequest}
                selectedThreadKey={props.selectedItemKey === childKey ? childKey : undefined}
                batchSelected={threadRowBatchSelected(props.batchThreadKeys, childKey, props.selectedItemKey)}
                subthreadCount={childSubthreadCount}
                subthreadsCollapsed={isSubthreadSectionCollapsed(child) && !trays.heldOpen(childKey)}
                onToggleSubthreads={
                  childSubthreadCount > 0 && canFoldSubthreads(child, canSetSubthreadsCollapsed)
                    ? toggleSubthreads
                    : undefined
                }
                thinkingThreadKeys={props.thinkingThreadKeys}
                agentCommandThreadKeys={props.agentCommandThreadKeys}
                snoozeClockNow={child.snoozedUntil !== undefined ? props.snoozeClockNow : undefined}
                thread={child}
                onPointerDownThread={
                  draggable(childKey) ? pointerDownSubthread : undefined
                }
                onOpenContextMenu={props.onOpenThreadContextMenu}
                onOpenPullRequestContextMenu={props.onOpenPullRequestContextMenu}
                onDetachPullRequests={props.onDetachPullRequests}
                onPrefetchPullRequests={props.onPrefetchPullRequests}
                onPrefetchGitWorkingState={props.onPrefetchGitWorkingState}
                onPrefetchTranscript={props.onPrefetchTranscript}
                onRevealSelectedThreadComplete={
                  props.onRevealSelectedThreadComplete
                }
                onSelectThread={selectThread}
                onSetReaction={props.onSetReaction}
                onSetThreadPin={props.onSetThreadPin}
                onUnbindMessagingBinding={props.onUnbindMessagingBinding}
              />,
              // A child's workers belong to the child, so they render under its
              // own row. They follow it out of this tray when it is unlinked,
              // because the child summary is what carries them.
              hasNativeSubAgents(child) ? (
                <NativeSubAgentsDisclosure
                  key={`${directory.key}:${childKey}:subagents`}
                  compact
                  nested
                  thread={child}
                />
              ) : null,
              // A sub-thread pages its own children. Its control closes its
              // subtree, so it never reads as the tray owner's.
              ...trays.pagesAfter(childKey).flatMap((pageParent) =>
                renderSubthreadPages(pageParent, props.pagedNavigation)),
              ];
            }) : null}
            {content.childRows ? renderSubthreadPages(parent, props.pagedNavigation) : null}
          </div>
        </div>
      );
    };
    const {
      unpinnedThreads,
      selectedUnpinnedThreads,
      directoryPinnedThreads,
      directoryThreadsCollapsed,
      directoryUnpinnedThreadCount,
      snoozedThreads,
      selectedSnoozedThreads,
      snoozedCollapsed,
      directorySnoozedThreadCount,
      nextSnoozeWakeAt,
      settledThreads,
      selectedSettledThreads,
      settledCollapsed,
      directorySettledThreadCount,
    } = expandedThreadModel;
    // Snoozed sits between Unpinned and Settled, drawn only while the project
    // has actively snoozed threads. Settled sits below it. Each pages on its own.
    const snoozedSectionDrawn = directorySnoozedThreadCount > 0;
    const settledSectionDrawn = directorySettledThreadCount > 0;
    const hasLowerSection = snoozedSectionDrawn || settledSectionDrawn;
    // Starting threads, placed where the owner will put each one. A sub-thread
    // lands under its parent wherever that row renders. A top-level thread
    // lands in its project: newest first among the unpinned rows, or before
    // ordinary pins when the project's unpinned rows are collapsed (main
    // pins it then so it stays visible), or beside the open transcript when
    // they are collapsed with nothing pinned.
    const renderedThreadKeys = new Set<string>();
    const startingSubthreadsByTray = new Map<string, PendingSidebarRow[]>();
    const draftParentKeys = new Set<string>();
    const directoryRoots = startingRootsByProject.get(directory.key);
    if (props.startingThreads?.length) {
      const touchThread = (key: string) => {
        renderedThreadKeys.add(key);
        for (const creation of unplacedByThread.get(key) ?? []) placedStartingThreadKeys.add(creation.selectionKey);
      };
      for (const root of roots) {
        const key = threadSummaryIdentityKey(root);
        touchThread(key);
        for (const child of trays.subtreeKeys(key)) touchThread(child);
      }
      // A row folded away under a sub-thread has landed too; it is just closed.
      for (const key of trays.foldedKeys) {
        for (const creation of unplacedByThread.get(key) ?? []) placedStartingThreadKeys.add(creation.selectionKey);
      }
      for (const root of roots) {
        const key = threadSummaryIdentityKey(root);
        const starts = selectUnlandedStartingThreads(startsInTray(key, trays.subtreeKeys(key)),
          { has: (threadKey) => renderedThreadKeys.has(threadKey) || trays.folded(threadKey) });
        if (!starts.length) continue;
        startingSubthreadsByTray.set(key, starts);
        for (const creation of starts) if (isSubthreadLaunchpadDraft(creation)) draftParentKeys.add(creation.parentThreadKey);
      }
    }
    const belongsToTray = (key: string) => renderedThreadKeys.has(key) || trays.folded(key);
    const startingRootThreads = selectUnlandedStartingThreads(directoryRoots, { has: belongsToTray })
      .filter((creation) => !creation.parentThreadKey || !belongsToTray(creation.parentThreadKey));
    // A sub-thread being written opens its parent's tray and gives the
    // parent its chevron, as the thread will once it lands.
    const holdsSubthreadDraft = (threadKey: string): boolean =>
      draftParentKeys.size > 0
      && (draftParentKeys.has(threadKey)
        || trays.subtree(threadKey).some((child) => draftParentKeys.has(threadSummaryIdentityKey(child))));
    const startingRootSlot = !directoryThreadsCollapsed
      ? "unpinned"
      : (directory.pinnedRootCount ?? 0) > 0 ? "pinned" : "selected";
    const unpinnedDividerShown = !threadFilter && shouldShowUnpinnedDivider({
      kind: directory.kind,
      hasUnpinnedRows: directoryUnpinnedThreadCount > 0
        || (startingRootSlot === "unpinned" && startingRootThreads.length > 0),
      pinnedRootCount: directory.pinnedRootCount ?? 0,
      collapsed: directory.directoryThreadsCollapsed,
      reopenedFromDivider: unpinnedReopenedKeysRef.current.has(directory.key),
    });
    const renderStartingRootThreads = (slot: typeof startingRootSlot): ReactElement[] | null =>
      slot === startingRootSlot
        ? startingRootThreads.map((creation) => (
            <PendingThreadRow
              key={`${directory.key}:${creation.selectionKey}`}
              compact
              entry={creation}
              locationMode="kind"
              selected={startingThreadIsSelected(creation, props.selectedItemKey)}
              onSelect={props.onSelectStartingThread}
            />
          ))
        : null;
    // Range selection must use the same ordered, depth-first trays as the
    // rendered rows. Raw child pages can have a different order and omit
    // visible grandchildren from the range.
    const selectionOrder = [
      ...directoryPinnedThreads,
      ...selectedUnpinnedThreads,
      ...(directoryThreadsCollapsed ? [] : unpinnedThreads),
      ...selectedSnoozedThreads,
      ...snoozedThreads,
      ...selectedSettledThreads,
      ...settledThreads,
    ].flatMap((thread) => {
      const key = threadSummaryIdentityKey(thread);
      return [
        key,
        ...(isSubthreadSectionCollapsed(thread)
          ? []
          : trays.subtree(key).map(threadSummaryIdentityKey)),
      ];
    });
    rowContextByDirectoryKey.set(directory.key, { directory, selectionOrder });
    const renderPinnedAppendTarget = Boolean(
      props.onReorderThreadPins
      && directoryUnpinnedThreadCount > 0
    );
    // Kept pins sort first, so the Keep at top slot sits before the first
    // ordinary pin: below the last kept pin, or above the pins when none is
    // kept yet. With no ordinary pin loaded it would share the append
    // target's boundary; dropping on the last kept row's lower half keeps
    // there.
    const firstOrdinaryPinIndex = directoryPinnedThreads.findIndex((thread) => !isKeptAtTopThread(thread));
    const startingPinnedIndex = firstOrdinaryPinIndex < 0 ? directoryPinnedThreads.length : firstOrdinaryPinIndex;
    const keepAtTopSeamIndex = props.onReorderThreadPins ? firstOrdinaryPinIndex : -1;
    const renderUnpinnedRow = (
      thread: NavigationThreadSummary,
    ): ReactElement => {
      const threadKey = threadSummaryIdentityKey(thread);
      const children = trays.subtree(threadKey);
      const tray = renderStaticSubthreads(thread);
      const ordinarySubthreadCount = children.length;
      const holdsDraft = holdsSubthreadDraft(threadKey);
      const subthreadCount = getSubthreadDisclosureCount(
        thread,
        ordinarySubthreadCount,
        ordinaryChildCounts.get(threadKey),
      ) + (holdsDraft ? 1 : 0);
      const subthreadsCollapsed = isSubthreadSectionCollapsed(thread) && !holdsDraft;
      return (
        <Fragment key={`${directory.key}:${threadKey}`}>
          <ThreadRow
            key={`${directory.key}:${threadKey}`}
            approvalRequestThreadKeys={props.approvalRequestThreadKeys}
            terminalThreadKeys={props.terminalThreadKeys}
            inputRequestThreadKeys={props.inputRequestThreadKeys}
            queuedMessageThreadKeys={props.queuedMessageThreadKeys}
            hasUnsentDraft={props.draftThreadKeys?.[threadKey] === true}
            composerSourceThreadKey={props.composerSourceThreadKey}
            actionsMenuOpen={threadKey === props.actionsMenuThreadKey}
            renaming={isRenamingRow(props.renamingRow, threadKey, directory.key)}
            onRequestRename={props.onRequestRenameThread}
            onCommitRename={props.onCommitRenameThread}
            compact
            directoryKey={directory.key}
            revealThreadRowKey={revealThreadRowKey}
            pointerDraggable={Boolean(props.onReorderThreadPins)}
            includeLinkedDirectories
            linkedDirectoryMode={getDirectoryRowLinkedDirectoryMode(thread)}
            revealSelectedThreadRequest={rowRevealSelectedThreadRequest}
            selectedThreadKey={props.selectedItemKey === threadKey ? threadKey : undefined}
            batchSelected={threadRowBatchSelected(props.batchThreadKeys, threadKey, props.selectedItemKey)}
            subthreadCount={subthreadCount}
            subthreadsCollapsed={subthreadsCollapsed}
            thinkingThreadKeys={props.thinkingThreadKeys}
            agentCommandThreadKeys={props.agentCommandThreadKeys}
            snoozeClockNow={thread.snoozedUntil !== undefined ? props.snoozeClockNow : undefined}
            thread={thread}
            threadPinState="unpinned"
            retainedForSelection={selectedUnpinnedThreads.includes(thread) || selectedSnoozedThreads.includes(thread) || selectedSettledThreads.includes(thread)}
            onToggleSubthreads={
              subthreadCount > 0
                && canFoldSubthreads(thread, canSetSubthreadsCollapsed)
                ? toggleSubthreads
                : undefined
            }
            onPointerDownThread={pointerDownThread}
            onOpenContextMenu={props.onOpenThreadContextMenu}
            onOpenPullRequestContextMenu={props.onOpenPullRequestContextMenu}
            onDetachPullRequests={props.onDetachPullRequests}
            onPrefetchPullRequests={props.onPrefetchPullRequests}
            onPrefetchGitWorkingState={props.onPrefetchGitWorkingState}
            onPrefetchTranscript={props.onPrefetchTranscript}
            onRevealSelectedThreadComplete={props.onRevealSelectedThreadComplete}
            onSelectThread={selectThread}
            onSetReaction={props.onSetReaction}
            onSetThreadPin={props.onSetThreadPin}
            onUnbindMessagingBinding={props.onUnbindMessagingBinding}
          />
          {tray}
        </Fragment>
      );
    };
    // All foldable sections share one divider: the label (caret, name,
    // count) folds and opens; a pointer press on the bar beside it scrolls to
    // the section's start. Each sticks under the project header and to the
    // bottom of the list, Snoozed between Unpinned and Settled.
    const renderSectionDivider = (section: DirectoryThreadSection): ReactElement => {
      const settled = section === "settled";
      const snoozed = section === "snoozed";
      const collapsed = settled
        ? settledCollapsed
        : snoozed
          ? snoozedCollapsed
          : directoryThreadsCollapsed;
      const setCollapsed = settled
        ? props.onSetDirectorySettledCollapsed
        : snoozed
          ? props.onSetDirectorySnoozedCollapsed
          : props.onSetDirectoryThreadsCollapsed;
      const openSectionMenu = !settled && !snoozed && props.onOpenDirectoryContextMenu && isPinnableDirectoryKind(directory)
        ? props.onOpenDirectoryContextMenu : undefined;
      const sectionLabel = settled ? "Settled" : snoozed ? "Snoozed" : "Unpinned";
      const sectionCount = settled
        ? directorySettledThreadCount
        : snoozed
          ? directorySnoozedThreadCount
          : directoryUnpinnedThreadCount;
      const wakeLabel = snoozed && nextSnoozeWakeAt !== undefined
        ? formatSnoozeWakeTime(nextSnoozeWakeAt, props.snoozeClockNow ?? Date.now())
        : undefined;
      const ariaLabel = wakeLabel
        ? `${collapsed ? "Show" : "Hide"} ${section} threads for ${directoryDisplayLabel}, next wake ${wakeLabel}`
        : `${collapsed ? "Show" : "Hide"} ${section} threads for ${directoryDisplayLabel}`;
      const openArchiveSettledMenu = settled && !directoryUnconfigured ? props.onOpenArchiveSettledMenu : undefined;
      const handleDividerPointerDown = (event: ReactPointerEvent<HTMLButtonElement>): void => {
        directoryDividerBarPressRef.current =
          event.button === 0
          && (event.target as Element).closest(
            ".directory-row__thread-divider-label",
          ) === null
            ? event.currentTarget
            : undefined;
      };
      const handleDividerClick = (event: MouseEvent<HTMLButtonElement>): void => {
        // `detail` 0 is the keyboard, even after a stray
        // press that never became a click.
        const pressedBar = event.detail > 0
          && directoryDividerBarPressRef.current === event.currentTarget;
        directoryDividerBarPressRef.current = undefined;
        if (
          directoryUnconfigured
          || Date.now() - lastDirectoryThreadDropAtRef.current <
            POST_DRAG_CLICK_SUPPRESS_MS
        ) {
          return;
        }
        const stickyDivider = event.currentTarget.closest<HTMLElement>(".directory-row__thread-divider")
          ?? event.currentTarget;
        // The label (chevron, name, count) toggles the
        // list. A pointer press on the rest of the bar,
        // the rules either side, scrolls back to the
        // start of the section: from deep in a
        // long list that is the other way out.
        if (pressedBar) {
          scrollToDirectoryThreads(stickyDivider);
          return;
        }
        directoryThreadsOpenFromBottomRef.current =
          collapsed && isStuckToListBottom(stickyDivider)
            ? { directoryKey: directory.key, section, at: Date.now() }
            : undefined;
        if (section === "unpinned" && collapsed) {
          unpinnedReopenedKeysRef.current.add(directory.key);
        }
        void setCollapsed?.(directory, !collapsed);
      };
      const labelNode = (
        <span className="directory-row__thread-divider-label">
          <span
            aria-hidden="true"
            className={`directory-row__thread-divider-chevron${
              collapsed ? "" : " is-open"
            }`}
          />
          <span>{sectionLabel}</span>
          {/* Open or closed: hiding it while open made
              the label, and the rules beside it, change
              width on every toggle. Drawn by CSS from
              `data-count`: the aria-label names the action,
              and WCAG 2.5.3 wants every visible text word
              in it, so a text-node count would have to
              rename the button. It was never in the name. */}
          <span
            aria-hidden="true"
            className="directory-row__thread-divider-count"
            data-count={sectionCount}
          />
          {wakeLabel ? (
            <span
              aria-hidden="true"
              className="directory-row__thread-divider-wake"
              data-wake={`· ${wakeLabel}`}
            />
          ) : null}
        </span>
      );
      return (
        <div className="directory-row__threads-slot" data-divider-section={section} role="listitem">
          <span className="directory-row__thread-divider-origin" aria-hidden="true" />
          {openArchiveSettledMenu ? (
            <div
              className="recents-pinned-divider directory-row__thread-divider directory-row__thread-divider--with-action"
              data-section={section}
              data-expanded={String(!collapsed)}
              onContextMenu={(event) => {
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                openArchiveSettledMenu(directory, { x: event.clientX, y: event.clientY, anchorTop: rect.top });
              }}
            >
              <button
                type="button"
                className="directory-row__thread-divider-toggle"
                aria-expanded={!collapsed}
                aria-label={ariaLabel}
                disabled={directoryUnconfigured || !setCollapsed}
                onPointerDown={handleDividerPointerDown}
                onClick={handleDividerClick}
              >
                {labelNode}
              </button>
              <button
                type="button"
                className="directory-row__thread-divider-action"
                aria-haspopup="menu"
                aria-expanded={props.openArchiveSettledMenuDirectoryKey === directory.key}
                aria-label={`Archive Settled in ${directoryDisplayLabel}`}
                onClick={(event) => {
                  event.stopPropagation();
                  const rect = event.currentTarget.getBoundingClientRect();
                  openArchiveSettledMenu(
                    directory,
                    {
                      x: rect.right,
                      y: rect.bottom + 4,
                      anchorTop: rect.top,
                      anchorLeft: rect.left,
                      anchorRight: rect.right,
                    },
                    { toggle: true },
                  );
                }}
              >
                <span>Archive Settled</span>
                <span aria-hidden="true" className="directory-row__thread-divider-action-caret">▸</span>
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="recents-pinned-divider directory-row__thread-divider"
              data-section={section}
              aria-expanded={!collapsed}
              aria-label={ariaLabel}
              disabled={directoryUnconfigured || !setCollapsed}
              // Unpinned's menu is the project's, which holds Settle Unpinned….
              onContextMenu={openSectionMenu ? (event) => {
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                openSectionMenu(directory, { x: event.clientX, y: event.clientY, anchorTop: rect.top });
              } : undefined}
              onPointerDown={handleDividerPointerDown}
              onClick={handleDividerClick}
            >
              {labelNode}
            </button>
          )}
        </div>
      );
    };
    const hasRootResourceControls = Boolean((rootResource?.loading && !rootResource.state.page)
      || rootResource?.state.rebaselineRequired || rootResource?.state.page?.nextCursor);
    const rootResourceControls = (
      <>
        {rootResource?.loading && !rootResource.state.page ? <p className="sidebar-empty directory-row__empty">Loading threads…</p> : null}
        {rootResource?.state.rebaselineRequired ? (
          <SidebarShowMore kind="reload" label="Reload this directory" onClick={() => void props.pagedNavigation?.restart(rootResourceId)} />
        ) : rootResource?.state.page?.nextCursor ? (
          <SidebarShowMore busy={Boolean(rootResource.loadingMore)} label="Load more threads" onClick={() => void props.pagedNavigation?.loadMore(rootResourceId)} />
        ) : null}
      </>
    );

    return (
      <section
        key={directory.key}
        className="directory-row"
        data-hover-stable-row="directory"
        data-thread-pin-scope="directory"
        data-directory-key={directory.key}
        data-directory-pinned={directoryPinned ? "true" : undefined}
      >
        <div
          // The modifier classes mirror booleans this render already
          // computes, so the CSS that swaps the count block for the
          // launchpad cluster can match plain classes instead of
          // re-running :has() subtree scans on every header hover —
          // and `--with-launchpad` scopes the hover fade so a row that
          // renders no cluster never blanks its counts with nothing in
          // their place. A remote-only row's lone "+" is not a split pair.
          ref={observeDirectoryHeaderHeight}
          className={`directory-row__header${
            hasLaunchCluster ? " directory-row__header--with-launchpad" : ""
          }${
            props.onOpenFederationTargetMenu && !directoryUnconfigured
              ? " directory-row__header--split"
              : ""
          }${
            !directoryUnconfigured && hasPendingLaunchpadState(directory)
              ? " directory-row__header--has-draft"
              : ""
          }${directoryDraggable ? " is-draggable" : ""}`}
          onPointerDown={
            directoryDraggable
              ? (event) => beginDirectoryDrag(event, directory)
              : undefined
          }
          onKeyDown={
            directoryDragEnabled && directoryPinned
              ? (event) => {
                  const direction = matchMoveHotkey(event);
                  if (direction === null) return;
                  event.preventDefault();
                  movePinnedDirectoryByKeyboard(directory, direction);
                }
              : undefined
          }
        >
          <button
            ref={(element) => {
              if (element) projectHeaders.current.set(directory.key, element);
              else projectHeaders.current.delete(directory.key);
            }}
            data-hover-stable-release="directory"
            aria-label={directorySummaryLabel}
            aria-expanded={expanded}
            aria-pressed={selectedDirectory}
            className={`thread-row thread-row--compact directory-row__summary${
              selectedDirectory ? " is-selected" : ""
            }${
              flashedProjectKey === directory.key ? " is-revealed" : ""
            }${
              directoryUnconfigured ? " directory-row__summary--unconfigured" : ""
            }`}
            type="button"
            onBlur={directoryUnconfigured ? unavailableDirectoryTooltip.hide : undefined}
            // Expanding, collapsing or dragging the project closes its card.
            onPointerDown={projectCardRef ? () => projectCardRef.current?.hide() : undefined}
            onClick={(event) => {
              props.onSelectDirectory?.(
                directory,
                event,
                directorySelectionOrder,
              );
              if (event.metaKey || event.shiftKey) {
                return;
              }
              setExpandedByKey((current) => ({
                ...current,
                [directory.key]: !expanded,
              }));
            }}
            onContextMenu={(() => {
              const openMenu = props.onOpenDirectoryContextMenu;
              if (!openMenu || !(isPinnableDirectoryKind(directory)
                || props.placeholderOffersDirectoryContextMenu?.(directory))) {
                return undefined;
              }
              return (event) => {
                event.preventDefault();
                projectCardRef?.current?.hide();
                const rect = event.currentTarget.getBoundingClientRect();
                // Anchor at the cursor so the menu lands where the
                // user clicked, but pass `anchorTop` so the
                // viewport-flip path in `placeThreadContextMenu`
                // re-anchors above the row (not above the cursor)
                // when the menu would overflow the bottom edge.
                openMenu(directory, {
                  x: event.clientX,
                  y: event.clientY,
                  anchorTop: rect.top,
                });
              };
            })()}
            onFocus={
              directoryUnconfigured
                ? (event) => unavailableDirectoryTooltip.show(
                    event.currentTarget,
                    unconfiguredTooltip,
                  )
                : undefined
            }
            onMouseEnter={(event) => {
              const card = projectCardRef?.current;
              if (card?.applies(directory)) {
                card.enter(event.currentTarget, directory);
              } else if (directoryUnconfigured) {
                unavailableDirectoryTooltip.show(event.currentTarget, unconfiguredTooltip);
              }
            }}
            onMouseLeave={(event) => {
              projectCardRef?.current?.leave(event.currentTarget);
              if (directoryUnconfigured) unavailableDirectoryTooltip.hide();
            }}
          >
            <span className="directory-row__summary-main">
              <span
                aria-hidden="true"
                className={`directory-row__chevron${expanded ? " is-open" : ""}`}
              />
              {/* Icon only where it distinguishes: a glyph on EVERY row
                  carried no information (2026-08 density pass dropped the
                  folder icon; the transcript-gaps pass dropped the
                  workspace icon too — one Workspaces row with a mark read
                  as an inconsistency, not a signal). Only the synthetic
                  unlinked catch-all keeps its dot, because that row is not
                  a real directory at all. */}
              {directory.kind === "unlinked" ? (
                <span aria-hidden="true" className="directory-row__icon">
                  <UnlinkedDotIcon size={14} />
                </span>
              ) : null}
              <span className="directory-row__title-wrap">
                <span className="thread-row__title directory-row__title">
                  {directoryDisplayLabel}
                </span>
              </span>
              {allMachinesCtx && "consolidatedGroup" in directory && directory.consolidatedGroup ? (
                <ConsolidatedProjectMachineStack
                  members={(directory.consolidatedGroup as ConsolidatedProjectGroup).members}
                  machinesById={allMachinesCtx.machinesById}
                />
              ) : null}
            </span>
            {/* Whitespace between the visible pieces renders nothing in grid
                and flex, but keeps them separate words for axe, which joins
                the header's text nodes as they stand (see the label above). */}
            {" "}
            <span className="directory-row__summary-meta">
              {forgeActivityPaused ? (
                <span
                  aria-hidden="true"
                  className="directory-row__paused tooltip-target"
                  data-tooltip={forgeAutomationMenuAvailable
                    ? "Forge activity paused. Right-click for Forge Automation."
                    : "Forge activity paused."}
                >
                  <PauseIcon size={10} strokeWidth={2.5} />
                  Paused
                </span>
              ) : null}
              {" "}
              {activeThreadCount > 0 ? (
                <DirectoryCount
                  activeCount={activeThreadCount}
                  className="directory-row__active-count"
                  count={activeThreadCount}
                  indicator={<ThinkingScanner compact />}
                  tone="active"
                  tooltipText={activeThreadLabel}
                />
              ) : null}
              {" "}
              {remoteActiveThreadCount > 0 ? (
                <DirectoryCount
                  remoteActiveCount={remoteActiveThreadCount}
                  className="directory-row__remote-active-count"
                  count={remoteActiveThreadCount}
                  indicator={<ThinkingScanner compact />}
                  tone="remote-active"
                  tooltipText={formatRemoteActiveThreadCount(remoteActiveThreadCount)}
                />
              ) : null}
              {" "}
              {reviewThreadCount > 0 ? (
                <DirectoryCount
                  className="directory-row__review-count"
                  count={reviewThreadCount}
                  indicator={
                    <span aria-hidden="true" className="thread-row__status-cookie" />
                  }
                  reviewCount={reviewThreadCount}
                  tone="idle"
                  tooltipText={formatReviewThreadCount(reviewThreadCount)}
                />
              ) : null}
            </span>
          </button>

          {remoteLaunchOnly ? (
            // No checkout here, so there is no local half to split from: the
            // one "+" is the machine menu, and a peer that lacks the project
            // says so in it.
            <span className="directory-row__launchpad-cluster">
              <button
                aria-label={`Start a new thread in ${directoryDisplayLabel} on another machine`}
                aria-haspopup="menu"
                aria-expanded={
                  props.openFederationTargetMenuDirectoryKey === directory.key
                }
                className="directory-row__launchpad-button"
                type="button"
                onClick={(event) => openFederationTargetMenu(directory, event)}
              >
                <NewThreadIcon size={16} />
              </button>
            </span>
          ) : directoryUnconfigured ? null : (
            <span
              className={`directory-row__launchpad-cluster${
                props.onOpenFederationTargetMenu
                  ? " directory-row__launchpad-cluster--split"
                  : ""
              }`}
            >
              <button
                aria-label={`Open new thread launchpad for ${directoryDisplayLabel}`}
                className={`directory-row__launchpad-button${
                  hasPendingLaunchpadState(directory) ? " has-draft" : ""
                }`}
                type="button"
                onClick={() => {
                  void props.onOpenLaunchpad(directory, directory.launchpad?.backend);
                }}
              >
                <NewThreadIcon size={16} />
              </button>
              {props.onOpenFederationTargetMenu ? (
                <button
                  // The row scopes the result: the chosen machine opens its
                  // own project of the same name (or its Workspaces, from the
                  // Workspaces row), and a machine without that project says
                  // so instead of quietly starting the thread in Workspaces.
                  aria-label={`Start a new thread in ${directoryDisplayLabel} on another machine`}
                  aria-haspopup="menu"
                  aria-expanded={
                    props.openFederationTargetMenuDirectoryKey === directory.key
                  }
                  className="directory-row__launchpad-targets-button"
                  type="button"
                  onClick={(event) => openFederationTargetMenu(directory, event)}
                >
                  {/* Heavier stroke at a smaller size: at the icon library's
                      1.75 default a 12px chevron read washed out next to the
                      16px launchpad glyph, so the pair looked like two
                      different treatments rather than one control. */}
                  <ChevronDownIcon size={14} strokeWidth={2} />
                </button>
              ) : null}
            </span>
          )}
        </div>

            {expanded ? (
              <div className="directory-row__details">
                {visibleThreadCount > 0 || startingRootThreads.length > 0 ? (
                  <div
                    className={`sidebar-list sidebar-list--compact directory-row__threads${
                      snoozedSectionDrawn ? " directory-row__threads--snoozed" : ""
                    }${
                      settledSectionDrawn ? " directory-row__threads--settled" : ""
                    }`}
                    role="list"
                    aria-label={`Threads in ${directoryDisplayLabel}`}
                  >
                    {directoryPinnedThreads.map((thread, pinnedIndex) => {
	                      const threadKey = threadSummaryIdentityKey(thread);
                          const ordinarySubthreadCount =
                            trays.subtree(threadKey).length;
                          const holdsDraft = holdsSubthreadDraft(threadKey);
                          const subthreadCount = getSubthreadDisclosureCount(
                            thread,
                            ordinarySubthreadCount,
                            ordinaryChildCounts.get(threadKey),
                          ) + (holdsDraft ? 1 : 0);
                          const subthreadsCollapsed = isSubthreadSectionCollapsed(thread) && !holdsDraft;
                          const tray = renderStaticSubthreads(thread);
	                      return (
                            <Fragment key={`${directory.key}:${threadKey}`}>
                              {pinnedIndex === keepAtTopSeamIndex ? (
                                // Same role-carrying boundary as the append
                                // target below; see its comment. It grows to
                                // hold the slot only while a drag is live.
                                <KeepAtTopSlot
                                  label={`Keep thread at top of pinned threads for ${directoryDisplayLabel}`}
                                />
                              ) : null}
                              {pinnedIndex === startingPinnedIndex ? renderStartingRootThreads("pinned") : null}
	                        <ThreadRow
	                          key={`${directory.key}:${threadKey}`}
                          approvalRequestThreadKeys={props.approvalRequestThreadKeys}
                          terminalThreadKeys={props.terminalThreadKeys}
                          inputRequestThreadKeys={props.inputRequestThreadKeys}
                          queuedMessageThreadKeys={props.queuedMessageThreadKeys}
                          hasUnsentDraft={props.draftThreadKeys?.[threadKey] === true}
                          composerSourceThreadKey={props.composerSourceThreadKey}
                          actionsMenuOpen={threadKey === props.actionsMenuThreadKey}
                          renaming={isRenamingRow(props.renamingRow, threadKey, directory.key)}
                          onRequestRename={props.onRequestRenameThread}
                          onCommitRename={props.onCommitRenameThread}
                          compact
                          directoryKey={directory.key}
                          revealThreadRowKey={revealThreadRowKey}
                          pointerDraggable={Boolean(props.onReorderThreadPins)}
                          includeLinkedDirectories
                          linkedDirectoryMode={getDirectoryRowLinkedDirectoryMode(thread)}
                          revealSelectedThreadRequest={
                            rowRevealSelectedThreadRequest
                          }
	                          selectedThreadKey={props.selectedItemKey === threadKey ? threadKey : undefined}
	                          batchSelected={threadRowBatchSelected(props.batchThreadKeys, threadKey, props.selectedItemKey)}
                              subthreadCount={subthreadCount}
                              subthreadsCollapsed={subthreadsCollapsed}
	                          thinkingThreadKeys={props.thinkingThreadKeys}
	                          agentCommandThreadKeys={props.agentCommandThreadKeys}
                          snoozeClockNow={thread.snoozedUntil !== undefined ? props.snoozeClockNow : undefined}
                          thread={thread}
                          threadPinState="pinned"
                              onToggleSubthreads={
                                subthreadCount > 0
                                  && canFoldSubthreads(thread, canSetSubthreadsCollapsed)
                                  ? toggleSubthreads
                                  : undefined
                              }
                          onPointerDownThread={pointerDownThread}
                          onMovePinnedThread={movePinnedThread}
                          onOpenContextMenu={props.onOpenThreadContextMenu}
                          onOpenPullRequestContextMenu={props.onOpenPullRequestContextMenu}
                          onDetachPullRequests={props.onDetachPullRequests}
                          onPrefetchPullRequests={props.onPrefetchPullRequests}
                          onPrefetchGitWorkingState={props.onPrefetchGitWorkingState}
                          onPrefetchTranscript={props.onPrefetchTranscript}
                          onRevealSelectedThreadComplete={
                            props.onRevealSelectedThreadComplete
                          }
                          onSelectThread={selectThread}
                          onSetReaction={props.onSetReaction}
                          onSetThreadPin={props.onSetThreadPin}
	                          onUnbindMessagingBinding={props.onUnbindMessagingBinding}
	                        />
                              {tray}
                            </Fragment>
	                      );
                    })}
                    {startingPinnedIndex === directoryPinnedThreads.length ? renderStartingRootThreads("pinned") : null}

                    {renderPinnedAppendTarget ? (
                      <div
                        className="directory-row__pin-drop-boundary"
                        // The slot's `aria-hidden` is REMOVED for the duration
                        // of a pin drag (`setThreadPinAppendTargetActive`), so
                        // mid-drag this subtree exposes a `separator` to the
                        // `role="list"` above. Role-less, the boundary would be
                        // transparent and that separator would become an
                        // unallowed owned child; as a `listitem` it is the
                        // separator's parent and the list stays valid in both
                        // states. No axe run catches this — the gate never
                        // scans mid-drag.
                        role="listitem"
                      >
                        <div
                          aria-label={`Pin thread after pinned threads for ${directoryDisplayLabel}`}
                          aria-hidden="true"
                          className="directory-row__pin-drop-slot"
                          role="separator"
                        />
                      </div>
                    ) : null}

                    {pinResource && ((pinResource.loading && !pinResource.state.page)
                      || pinResource.state.rebaselineRequired || pinResource.state.page?.nextCursor
                      || (pinResource.state.page?.rangeStart ?? 0) > 0) ? (
                      <div role="listitem">
                        {pinResource.loading && !pinResource.state.page ? <p className="sidebar-empty">Loading pinned threads…</p> : null}
                        {(pinResource.state.page?.rangeStart ?? 0) > 0 && !pinResource.state.rebaselineRequired ? (
                          <SidebarShowMore kind="reload" busy={Boolean(pinResource.loadingMore)} label="Show pinned threads from beginning" onClick={() => void props.pagedNavigation?.restart(pinResourceId)} />
                        ) : null}
                        {pinResource.state.rebaselineRequired ? (
                          <SidebarShowMore kind="reload" label="Reload pinned threads" onClick={() => void props.pagedNavigation?.restart(pinResourceId)} />
                        ) : pinResource.state.page?.nextCursor ? (
                          <SidebarShowMore busy={Boolean(pinResource.loadingMore)} label="Load more pinned threads" onClick={() => void props.pagedNavigation?.loadMore(pinResourceId)} />
                        ) : null}
                      </div>
                    ) : null}

                    {renderStartingRootThreads("selected")}
                    {selectedUnpinnedThreads.map(renderUnpinnedRow)}
                    {unpinnedDividerShown ? renderSectionDivider("unpinned") : null}

                    {renderStartingRootThreads("unpinned")}
                    {!directoryThreadsCollapsed && rootResource && (rootResource.state.page?.rangeStart ?? 0) > 0 && !rootResource.state.rebaselineRequired ? (
                      <div className="directory-row__threads-slot" role="listitem">
                        <SidebarShowMore kind="reload" busy={Boolean(rootResource.loadingMore)} label="Show threads from beginning" onClick={() => void props.pagedNavigation?.restart(rootResourceId)} />
                      </div>
                    ) : null}
                    {directoryThreadsCollapsed
                      ? null
                      : unpinnedThreads.map(renderUnpinnedRow)}
                    {hasLowerSection && hasRootResourceControls ? (
                      <div className="directory-row__threads-slot" role="listitem">{rootResourceControls}</div>
                    ) : null}
                    {snoozedSectionDrawn ? (
                      <>
                        {selectedSnoozedThreads.map(renderUnpinnedRow)}
                        {renderSectionDivider("snoozed")}
                        {snoozedResource && !snoozedCollapsed && (snoozedResource.state.page?.rangeStart ?? 0) > 0 && !snoozedResource.state.rebaselineRequired ? (
                          <div className="directory-row__threads-slot" role="listitem">
                            <SidebarShowMore kind="reload" busy={Boolean(snoozedResource.loadingMore)} label="Show snoozed threads from beginning" onClick={() => void props.pagedNavigation?.restart(snoozedResourceId)} />
                          </div>
                        ) : null}
                        {snoozedThreads.map(renderUnpinnedRow)}
                        {snoozedResource && !snoozedCollapsed && (snoozedResource.state.rebaselineRequired
                          || snoozedResource.state.page?.nextCursor) ? (
                          <div className="directory-row__threads-slot" role="listitem">
                            {snoozedResource.state.rebaselineRequired ? (
                              <SidebarShowMore kind="reload" label="Reload snoozed threads" onClick={() => void props.pagedNavigation?.restart(snoozedResourceId)} />
                            ) : (
                              <SidebarShowMore busy={Boolean(snoozedResource.loadingMore)} label="Load more snoozed threads" onClick={() => void props.pagedNavigation?.loadMore(snoozedResourceId)} />
                            )}
                          </div>
                        ) : null}
                      </>
                    ) : null}
                    {settledSectionDrawn ? (
                      <>
                        {renderSectionDivider("settled")}
                        {selectedSettledThreads.map(renderUnpinnedRow)}
                        {settledResource && !settledCollapsed && (settledResource.state.page?.rangeStart ?? 0) > 0 && !settledResource.state.rebaselineRequired ? (
                          <div className="directory-row__threads-slot" role="listitem">
                            <SidebarShowMore kind="reload" busy={Boolean(settledResource.loadingMore)} label="Show settled threads from beginning" onClick={() => void props.pagedNavigation?.restart(settledResourceId)} />
                          </div>
                        ) : null}
                        {settledThreads.map(renderUnpinnedRow)}
                        {settledResource && !settledCollapsed && (settledResource.state.rebaselineRequired
                          || settledResource.state.page?.nextCursor) ? (
                          <div className="directory-row__threads-slot" role="listitem">
                            {settledResource.state.rebaselineRequired ? (
                              <SidebarShowMore kind="reload" label="Reload settled threads" onClick={() => void props.pagedNavigation?.restart(settledResourceId)} />
                            ) : (
                              <SidebarShowMore busy={Boolean(settledResource.loadingMore)} label="Load more settled threads" onClick={() => void props.pagedNavigation?.loadMore(settledResourceId)} />
                            )}
                          </div>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                ) : (
                  <p className="sidebar-empty directory-row__empty">
                    {directory.counts
                      ? (directory.counts.total > 0 && "consolidatedGroup" in directory
                          ? "Loading threads…"
                          : "No threads in this directory yet.")
                      : "Loading directory counts…"}
                  </p>
                )}
                {/* `directory-row__empty` reads as "empty" but means "a status
                    line in a directory's lane" — the sibling above already
                    wears it for "Loading directory counts…". Without it this
                    line keeps the sidebar-level 12px top margin and no lane
                    inset, so it landed 20px below that sibling and 8px to its
                    left. Both render together while a directory first opens. */}
                {hasLowerSection ? null : rootResourceControls}
              </div>
            ) : null}
          </section>
        );
      };

  const pinnedDirectoryRows = pinnedDirectories.map(renderDirectoryRow);
  const unpinnedDirectoryRows = unpinnedDirectories.map(renderDirectoryRow);
  // A row in the detail cache or an unread page is not necessarily in this
  // list. Keep an unplaced start until a project actually takes it.
  const unplacedStartingThreads = startingThreadsWithoutProject.filter(
    (creation) => !placedStartingThreadKeys.has(creation.selectionKey),
  );
  return (
    <div
      ref={directoryListRef}
      className="directory-list sidebar-list sidebar-list--dense"
      onClickCapture={recordDisclosurePress}
      onScroll={scheduleJumpTailCheck}
    >
      {unplacedStartingThreads.length > 0 ? (
        // No project or parent row this lens has loaded will take these, so
        // they wait at the top, the one place every lens can show them.
        <div className="sidebar-list sidebar-list--compact directory-list__starting" role="list" aria-label="Starting threads">
          {unplacedStartingThreads.map((creation) => (
            <PendingThreadRow
              key={creation.selectionKey}
              compact
              entry={creation}
              locationMode="label"
              selected={startingThreadIsSelected(creation, props.selectedItemKey)}
              showParent
              onOpenSubthreadDraftContextMenu={props.onOpenSubthreadDraftContextMenu}
              onSelect={props.onSelectStartingThread}
            />
          ))}
        </div>
      ) : null}
      {directoryPinSlotOpen ? (
        <div ref={directoryPinSlotRef} className="directories-pin-slot" aria-hidden="true">
          <PinIcon size={12} />
          Pin
        </div>
      ) : null}
      {pinnedDirectoryRows}
      {directoryDragEnabled && pinnedDirectories.length > 0 ? (
        <div
          ref={directoryDividerRef}
          className="directories-pinned-divider"
          role="separator"
          aria-label="Unpinned directories"
        >
          <span>Directories</span>
        </div>
      ) : null}
      {unpinnedDirectoryRows}
      {props.footer}
      <div ref={jumpTailRef} className="directory-list__jump-tail" aria-hidden="true" />
      {unavailableDirectoryTooltip.tooltipNode}
    </div>
  );
});
