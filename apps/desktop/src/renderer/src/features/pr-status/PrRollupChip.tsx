import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { createPortal } from "react-dom";
import { buildPullRequestStatusKey, type NavigationThreadSummary, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { selectLeadPullRequest, selectSignalPullRequests } from "@pwragent/shared/pull-request-rollup";
import { CloseIcon, EyeIcon } from "../../icons";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { TOOLTIP_GAP, tooltipBridgeRect } from "../../lib/tooltip-placement";
import {
  portalViewportTop,
  readHeldTriggerRect,
  TOOLTIP_HOVER_DELAY_MS,
  trackPointerForEnterableSurfaces,
} from "../../lib/useViewportTooltip";
import { HOVER_TRANSITION_GRACE_MS } from "../../lib/useHoverTransitionGrace";
import { statusPulseRef } from "../../lib/status-pulse";
import { useThreadPullRequestAttachments, type PullRequestAttachmentThread } from "../../lib/useThreadPullRequestAttachments";
import {
  resolvePrChipWatch,
  type ThreadPrWatches,
} from "../pr-watches/useThreadPrWatchIndicators";
import { MAX_COMPACT_STACK_MEMBERSHIPS, type CompactStackMembership } from "@pwragent/shared/stacks/stack-status";
import {
  type BridgedHoverCard,
  elementRect,
  hoverCardRegion,
  sidebarPrCardBridge,
} from "../../lib/hover-card-bridge";
import { getDesktopApi } from "../../lib/desktop-api";
import { readCachedStack, stackOwnerInstanceId } from "../stacks/stack-detail-cache";
import { useSelectedStackDetails } from "../stacks/useSelectedStackDetails";
import { StackHeading, StackLayerMeta, StackNode, StackTrunk } from "../stacks/StackBody";
import {
  collectHeldStackPrKeys,
  describeStackLayerHealth,
  groupStackRollup,
  knownPrStatus,
  stackLayerReadiness,
  stackMembershipForPr,
  stackPrIdentity,
} from "../stacks/stack-pr-data";
import { PrChip } from "./PrChip";
import { PrChipFace, prChipRepoPrefix } from "./PrChipFace";
import { PrCardActions } from "./PrCardActions";
import { PrStatusCard } from "./PrStatusCard";
import { placeRollupPopover, placeRollupPopoverBeside } from "./pr-rollup-popover-placement";
import { usePopoverRowCard, type PopoverRowCardControls } from "./usePopoverRowCard";
import {
  prChipModifierClasses,
  prStatusLabel,
  resolveLifecycleState,
  resolvePrChipPresentation,
  resolvePrChipQueueBadge,
} from "./pr-chip-state";
import { prBranchBehindLabel, type PrBranchDrift } from "./pr-branch-drift";
import { createRepoPrefixMatcher } from "./thread-pr-repository";
import {
  prNumberLabel,
  prOverflowLabel,
  prRollupLabel,
  prStackTimeLabel,
  resolvePrRollup,
} from "./pr-rollup";

type PrRollupChipProps = {
  prs: PrSummary[];
  stackThread?: NavigationThreadSummary;
  leadPrUrl?: string;
  /** Newline-joined URLs whose readiness the stack chip represents. */
  heldPrUrls?: string;
  /** Names the popover for assistive tech: "Pull requests for <title>". */
  threadTitle: string;
  /** Newline-joined URLs of the PRs that need their org/repo prefix. */
  repoPrefixedUrls: string;
  /** Owner identity for a compact row whose attached PRs were truncated. */
  attachmentThread?: PullRequestAttachmentThread;
  needsRepoPrefix?: (pr: PrSummary, prs: PrSummary[]) => boolean;
  onOpen: (url: string) => void;
  onOpenContextMenu?: (
    pr: PrSummary,
    position: { x: number; y: number; anchorTop?: number },
  ) => void;
  /**
   * Detaches one PR: Delete on the chip or a popover row, or a row's ✕. The
   * title line draws no ✕ on the chip itself; Minimal has no room for it.
   */
  onDetach?: (pr: PrSummary) => void;
  /** The popover's Detach all, with every PR the chip rolls up. */
  onDetachAll?: (prs: readonly PrSummary[]) => void;
  /** The thread branch's base drift, for the PR on that branch. */
  branchDrift?: PrBranchDrift;
  /** PR status key to measured drift for every attached PR in the list. */
  branchDrifts?: ReadonlyMap<string, PrBranchDrift>;
  /** The thread's active PR watches; a CI watch draws the eye. */
  prWatches?: ThreadPrWatches;
  /**
   * The repository whose PRs the thread's Auto-fix repairs, which the hover
   * card lists. From `resolveThreadAutoFixRepository`.
   */
  autoFixRepository?: string;
  /**
   * The row's hover prefetch. The chips line arms it for the chips in the
   * flow; this chip sits on the title line, outside that line.
   */
  onHoverStart?: () => void;
  onHoverEnd?: () => void;
  /**
   * `overflow` is Mission Control's `+N PRs` chip, drawn after the lead PR's
   * own chip (`resolvePrOverflow`). It counts and wears the state of the PRs
   * the lead leaves out, and opens the same list of every PR.
   */
  variant?: "rollup" | "overflow";
  /** Each attached PR's card can merge it, as the lead chip's does. */
  merge?: ComponentProps<typeof PrChip>["merge"];
};

/** Hover opens a peek; a click or the keyboard keeps it open. */
type OpenMode = "hover" | "pinned";

/**
 * The Minimal density's single PR chip, on the row's title line.
 *
 * One PR renders as the ordinary `PrChip`, so its hover card and context
 * menu behave as everywhere else. Several render as one chip wearing the
 * least ready PR's state (`resolvePrRollup`), with a scrollable popover that
 * lists them all. When exactly one of them is open, the chip names that PR
 * and counts the rest (`#12 +3`); otherwise it shows the count. The popover opens on hover and stays open while the pointer
 * moves into it; a click or Enter keeps it open until Escape, an outside
 * click, or a choice.
 *
 * In the sidebar the list is one of its enterable cards: it opens beside the
 * sidebar, as the thread and PR cards do, and shares their bridge
 * (`sidebarPrCardBridge`), so it replaces the thread's card rather than
 * showing over it, and the pointer keeps it while heading for it.
 */
export const PrRollupChip = memo(function PrRollupChip(props: PrRollupChipProps) {
  const driftFor = (pr: PrSummary): PrBranchDrift | undefined => {
    const key = buildPullRequestStatusKey(pr);
    return props.branchDrifts?.get(key) ?? (props.branchDrift?.prKey === key ? props.branchDrift : undefined);
  };
  if (props.variant === "overflow") {
    return props.prs.length > 1 ? <MultiPrRollupChip {...props} /> : null;
  }
  if (props.prs.length === 1) {
    const pr = props.prs[0]!;
    return (
      <span
        className="thread-row__pr-rollup"
        onMouseEnter={props.onHoverStart}
        onMouseLeave={props.onHoverEnd}
      >
        <PrChip
          pr={pr}
          showRepoPrefix={props.repoPrefixedUrls.split("\n").includes(pr.url)}
          stackThread={props.stackThread}
          branchDrift={driftFor(pr)}
          watch={resolvePrChipWatch(props.prWatches, pr, props.autoFixRepository)}
          onOpen={props.onOpen}
          onOpenContextMenu={props.onOpenContextMenu}
          onDetach={props.onDetach}
          hideDetachButton
          cardActions
          merge={props.merge}
        />
      </span>
    );
  }
  return <MultiPrRollupChip {...props} />;
});

function MultiPrRollupChip(props: PrRollupChipProps) {
  const [openMode, setOpenMode] = useState<OpenMode | null>(null);
  const open = openMode !== null;
  const attachments = useThreadPullRequestAttachments(open ? props.attachmentThread : undefined);
  const incomplete = Boolean(props.attachmentThread?.prsTruncated && !attachments.prs);
  const listPrs = attachments.prs ?? props.prs;
  const count = attachments.prs?.length ?? props.attachmentThread?.prCount ?? props.prs.length;
  const countUnknown = incomplete && props.attachmentThread?.prCount === undefined;
  const countLabel = `${count}${countUnknown ? "+" : ""}`;
  const moreCount = Math.max(0, count - 1);
  const rollup = resolvePrRollup(props.prs)!;
  const listRollup = listPrs === props.prs ? rollup : resolvePrRollup(listPrs);
  const stackPreview = props.stackThread?.stackMemberships;
  const needStackDetails = open && Boolean(stackPreview && (stackPreview.length >= MAX_COMPACT_STACK_MEMBERSHIPS
    || stackPreview.some(({ count, trunk }) => count > 1 && !trunk)));
  const stackDetails = useSelectedStackDetails({
    thread: needStackDetails ? props.stackThread : undefined,
    desktopApi: needStackDetails ? getDesktopApi() : undefined,
    allowLegacyLookup: false,
  });
  const stackOwner = open ? stackOwnerInstanceId(props.stackThread) : undefined;
  const availableStacks = stackDetails.stacks ?? (open
    ? props.stackThread?.stacks?.map(({ stack }) => stack)
      ?? [...new Set(stackPreview?.flatMap((member) => readCachedStack(stackOwner, member)?.value ?? []))]
    : undefined);
  const entries = open ? groupStackRollup(listRollup?.ordered ?? [], props.stackThread, availableStacks) : [];
  const ordered = entries.flatMap((entry) => "stack" in entry ? entry.rows.map(({ pr }) => pr) : [entry]);
  const orderIndices = new Map(ordered.map((pr, index) => [pr.url, index]));
  const groupCount = entries.length;
  const heldUrls = props.heldPrUrls ? new Set(props.heldPrUrls.split("\n")) : undefined;
  const heldStackKeys = (open || attachments.prs) && (props.stackThread || availableStacks?.length)
    ? collectHeldStackPrKeys(props.stackThread, availableStacks)
    : undefined;
  const hasAnyHold = Boolean(heldUrls || heldStackKeys);
  const isHeld = (pr: PrSummary) =>
    resolveLifecycleState(pr) === "open"
    && Boolean(heldUrls?.has(pr.url) || heldStackKeys?.has(stackPrIdentity(pr)));
  const overflow = props.variant === "overflow";
  const overflowLabel = countUnknown ? "More PRs" : prOverflowLabel(moreCount);
  // The PRs the chip itself speaks for: all of them, or the ones the lead
  // chip beside it leaves out. The list always holds every PR.
  const overflowLeadUrl = overflow
    ? props.leadPrUrl ?? selectLeadPullRequest(props.prs, isHeld)?.url
    : undefined;
  const chipScopePrs = overflowLeadUrl
    ? listPrs.filter((pr) => pr.url !== overflowLeadUrl)
    : listPrs;
  const chipSignalPrs = selectSignalPullRequests(chipScopePrs, isHeld);
  const chipRollup = resolvePrRollup(chipSignalPrs);
  const chipHeldOnly = chipScopePrs.length > 0 && chipSignalPrs.length === 0;
  const listSignalRollup = !open
    ? undefined
    : !overflow
      ? chipRollup
      : hasAnyHold
        ? resolvePrRollup(selectSignalPullRequests(listPrs, isHeld))
        : listRollup;
  const repoPrefixed = new Set(props.repoPrefixedUrls.split("\n"));
  const listRepoPrefix = attachments.prs && props.stackThread
    ? createRepoPrefixMatcher(props.stackThread, attachments.prs)
    : undefined;
  const summaryText = !open ? undefined
    : incomplete ? (attachments.failed ? "Couldn’t load all PRs" : "Loading PRs…")
    : hasAnyHold ? listSignalRollup?.summary ?? "Held by lower stack layers" : listRollup?.summary;
  const chipSummary = chipRollup?.summary ?? (chipHeldOnly ? "Held by lower stack layers" : undefined);
  const presentation = chipRollup && resolvePrChipPresentation(chipRollup.representative);
  const lead = chipRollup?.lead ?? (chipHeldOnly ? listRollup?.lead : undefined);
  const leadLabel = lead && !overflow
    ? prNumberLabel(
        lead,
        repoPrefixed.has(lead.url)
          || listRepoPrefix?.(lead) === true
          || (!listRepoPrefix && props.needsRepoPrefix?.(lead, listPrs) === true),
      )
    : undefined;
  // A prefixed lead (`org/repo#n`) draws its number as its own run, which
  // is what the draft bar centers under.
  const leadPrefix = leadLabel?.includes("/")
    ? leadLabel.slice(0, leadLabel.lastIndexOf("#"))
    : "";
  const triggerRef = useRef<HTMLSpanElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const focusedRow = useRef<{ url: string; element: HTMLButtonElement } | undefined>(undefined);
  const hoverTimerRef = useRef<number | null>(null);
  const popoverId = useId();
  const [position, setPosition] = useState<{
    top: number;
    left: number;
    maxHeight: number;
    /** The side the chip that opened the list is on: each row's PR chip sits there. */
    chipSide: "left" | "right";
    /**
     * Beside the sidebar, the strip that fills the gap to its edge
     * (`tooltipBridgeRect`), as the sidebar's other cards draw, so the
     * pointer crosses into the list over nothing else.
     */
    bridge?: { left: number; top: number; width: number; height: number };
  }>();
  // The list is one of the sidebar's enterable cards: showing it closes the
  // thread's card, and the bridge's grace keeps it while the pointer heads
  // for it across the row. A pinned list holds its place.
  const bridgeCardRef = useRef<BridgedHoverCard>({ hide: () => undefined });
  const openModeRef = useRef(openMode);
  openModeRef.current = openMode;
  bridgeCardRef.current.isPinned = () => openModeRef.current === "pinned";
  bridgeCardRef.current.getRect = () => elementRect(popoverRef.current);
  const cancelHoverDismiss = useCallback(
    (): void => sidebarPrCardBridge.keep(bridgeCardRef.current),
    [],
  );
  const dismissAfterGrace = useCallback(
    (): void => sidebarPrCardBridge.leaveTrigger(bridgeCardRef.current),
    [],
  );
  // Join the bridge in the update that opens the list, not in an effect after
  // it: the visible card closes before the list paints, and a pointer leaving
  // in the frame before effects run still starts the list's grace.
  const showOnBridge = (mode: OpenMode): void => {
    openModeRef.current = mode;
    sidebarPrCardBridge.shown(bridgeCardRef.current);
  };
  // `hide` is `close`, set once it exists below.
  const dismissImmediately = useCallback((): void => {
    const card = bridgeCardRef.current;
    sidebarPrCardBridge.hidden(card);
    card.hide();
  }, []);
  // The list holds the operator while the pointer is in it or its row card,
  // for the hover grace after the pointer leaves, or while focus is inside.
  // A held list ignores the layout under it: a scroll of the sidebar (a row
  // above gaining a chip, scroll anchoring) leaves it in place, and it closes
  // only once the operator lets go of it, pinned or not.
  const pointerInListRef = useRef(false);
  const listLeaveGraceRef = useRef<number | null>(null);
  const anchorLostWhileHeldRef = useRef(false);
  // Bumped when the chip moves under a pointer still resting on it: the list
  // follows the chip.
  const [anchorMoves, setAnchorMoves] = useState(0);
  const clearListLeaveGrace = (): void => {
    if (listLeaveGraceRef.current === null) return;
    window.clearTimeout(listLeaveGraceRef.current);
    listLeaveGraceRef.current = null;
  };
  // The row a PR menu opened from, outlined until focus comes back.
  const [menuTargetUrl, setMenuTargetUrl] = useState<string>();
  const openingMenuRef = useRef(false);
  const watchFor = (pr: PrSummary) =>
    resolvePrChipWatch(props.prWatches, pr, props.autoFixRepository);
  const watchStopHint = Boolean(props.onOpenContextMenu);
  const waitingForCi = chipRollup?.ordered.some((pr) => watchFor(pr)?.ci);
  const { branchDrift, branchDrifts, prWatches, autoFixRepository, merge, onDetach, stackThread } = props;
  const driftFor = useCallback((pr: PrSummary): PrBranchDrift | undefined => {
    const key = buildPullRequestStatusKey(pr);
    return branchDrifts?.get(key) ?? (branchDrift?.prKey === key ? branchDrift : undefined);
  }, [branchDrifts, branchDrift]);
  const renderCard = useCallback((pr: PrSummary, card: PopoverRowCardControls) => (
    <>
      <PrStatusCard
        pr={pr}
        branchDrift={driftFor(pr)}
        watch={resolvePrChipWatch(prWatches, pr, autoFixRepository)}
        watchStopHint={watchStopHint}
        stack={stackThread && stackMembershipForPr(stackThread, pr)}
        stackThread={stackThread}
      />
      <PrCardActions
        pr={pr}
        merge={merge}
        onDismiss={card.hide}
        onDetach={onDetach ? () => {
          // The trigger survives the detach confirmation and the list shortening.
          triggerRef.current?.focus();
          dismissImmediately();
          onDetach(pr);
        } : undefined}
        onLayoutChange={card.relayout}
      />
    </>
  ), [driftFor, prWatches, autoFixRepository, watchStopHint, merge, onDetach, dismissImmediately, stackThread]);
  const rowCard = usePopoverRowCard({
    popoverRef,
    livePrs: ordered,
    renderCard,
    onCardEnter: () => enterList(),
    onCardLeave: () => leaveList(),
  });
  const { reset: resetRowCard, forgetCrossedRow, hide: hideRowCard, getElement: getCardElement } = rowCard;

  // While the hover delay runs, what ends a tooltip's delay ends it too:
  // Escape, a scroll that moves the chip out from under the pointer, or the
  // window losing focus or size.
  const hoverDelayListenersRef = useRef<(() => void) | undefined>(undefined);
  const clearHoverTimer = (): void => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    hoverDelayListenersRef.current?.();
  };
  const listenDuringHoverDelay = (): void => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") clearHoverTimer();
    };
    const onScroll = (event: Event): void => {
      const scrolled = event.target;
      const trigger = triggerRef.current;
      if (
        (scrolled === window || scrolled === document || (scrolled instanceof Node && scrolled.contains(trigger)))
        && !(trigger && readHeldTriggerRect(trigger))
      ) {
        clearHoverTimer();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", clearHoverTimer);
    window.addEventListener("resize", clearHoverTimer);
    hoverDelayListenersRef.current = () => {
      hoverDelayListenersRef.current = undefined;
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", clearHoverTimer);
      window.removeEventListener("resize", clearHoverTimer);
    };
  };
  const close = useCallback((): void => {
    resetRowCard();
    pointerInListRef.current = false;
    if (listLeaveGraceRef.current !== null) {
      window.clearTimeout(listLeaveGraceRef.current);
      listLeaveGraceRef.current = null;
    }
    anchorLostWhileHeldRef.current = false;
    focusedRow.current = undefined;
    setOpenMode(null);
    setPosition(undefined);
    setMenuTargetUrl(undefined);
  }, [resetRowCard]);
  bridgeCardRef.current.hide = close;

  useEffect(() => () => clearHoverTimer(), []);
  useEffect(() => trackPointerForEnterableSurfaces(), []);
  useEffect(() => () => {
    if (listLeaveGraceRef.current !== null) window.clearTimeout(listLeaveGraceRef.current);
  }, []);

  const listHoldsOperator = useCallback((): boolean => {
    const active = document.activeElement;
    return pointerInListRef.current
      || listLeaveGraceRef.current !== null
      || Boolean(active && (popoverRef.current?.contains(active) || getCardElement()?.contains(active)));
  }, [getCardElement]);
  const enterList = (): void => {
    pointerInListRef.current = true;
    clearListLeaveGrace();
    cancelHoverDismiss();
  };
  // Leaving is never instant: the hover grace after it still holds the list.
  // Then a list whose chip moved meanwhile closes, pinned or not: it points
  // at nothing now. A hovered list's own grace closes it either way.
  const leaveList = (): void => {
    pointerInListRef.current = false;
    clearListLeaveGrace();
    listLeaveGraceRef.current = window.setTimeout(() => {
      listLeaveGraceRef.current = null;
      if (anchorLostWhileHeldRef.current && !listHoldsOperator()) dismissImmediately();
    }, HOVER_TRANSITION_GRACE_MS);
    if (openMode === "hover") dismissAfterGrace();
  };

  useEffect(() => {
    const card = bridgeCardRef.current;
    if (open) sidebarPrCardBridge.shown(card);
    else sidebarPrCardBridge.hidden(card);
  }, [open]);
  useEffect(() => {
    const card = bridgeCardRef.current;
    return () => sidebarPrCardBridge.hidden(card);
  }, []);

  useDismissableLayer({
    open,
    // The list claims Escape, so a sidebar card still waiting out its hover
    // delay never hears it: dismissing the list drops that card too.
    onDismiss: () => {
      sidebarPrCardBridge.dismissPending();
      close();
    },
    surfaceRef: popoverRef,
    triggerRef,
    getPortaledSurface: getCardElement,
  });

  // Beside the sidebar, as its other cards open; outside it, or with no room
  // beside it, below the chip, else above. A list too tall scrolls.
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    if (!trigger || !popover) return;
    // Measured past any cap from the last placement, so a list that grew
    // while open can take the room it now needs.
    const list = popover.querySelector<HTMLElement>(".pr-rollup-popover__list");
    const contentHeight = list
      ? popover.offsetHeight - list.clientHeight + list.scrollHeight
      : popover.offsetHeight;
    const chip = trigger.getBoundingClientRect();
    const region = hoverCardRegion(trigger)?.getBoundingClientRect();
    const beside = region && placeRollupPopoverBeside({
      region,
      chip,
      width: popover.offsetWidth,
      contentHeight,
      gap: TOOLTIP_GAP,
      viewport: { top: portalViewportTop(), width: window.innerWidth, height: window.innerHeight },
    });
    // Measured from the popover's border box; the strip is placed from its padding box.
    const gap = beside && tooltipBridgeRect(region, {
      left: beside.left,
      right: beside.left + popover.offsetWidth,
      top: beside.top,
      bottom: beside.top + Math.min(contentHeight, beside.maxHeight),
    });
    const bridge = gap
      ? { ...gap, left: gap.left - popover.clientLeft, top: gap.top - popover.clientTop }
      : undefined;
    const placed = beside ?? placeRollupPopover({
      chip,
      width: popover.offsetWidth,
      contentHeight,
      viewport: { width: window.innerWidth, height: window.innerHeight },
    });
    // The rows' chips, and their ✕, sit on the side nearest the pointer.
    const next = {
      ...placed,
      bridge,
      chipSide: (chip.left + chip.right) / 2 < placed.left + popover.offsetWidth / 2
        ? "left" as const
        : "right" as const,
    };
    setPosition((current) =>
      current
      && current.top === next.top
      && current.left === next.left
      && current.maxHeight === next.maxHeight
      && current.chipSide === next.chipSide
      && current.bridge?.left === next.bridge?.left
      && current.bridge?.top === next.bridge?.top
      && current.bridge?.width === next.bridge?.width
      && current.bridge?.height === next.bridge?.height
        ? current
        : next);
  }, [open, groupCount, ordered.length, incomplete, anchorMoves]);

  // An outside press closes it. A scroll of the chip's ancestors moves the
  // chip the popover is fixed beside: a held list stays put, a list whose
  // chip the pointer still rests on (or focus is on) follows it, and any
  // other closes. Sibling panes (including the auto-scrolling transcript)
  // cannot move that anchor.
  useEffect(() => {
    if (!open) return;
    // A PR menu opened from a row sits outside the list: choosing from it
    // keeps the list, so the next PR is one right-click away.
    const inside = (target: EventTarget | null): boolean =>
      target instanceof Node
      && Boolean(
        popoverRef.current?.contains(target)
        || triggerRef.current?.contains(target)
        || getCardElement()?.contains(target)
        || (target instanceof Element && target.closest(".thread-context-menu")),
      );
    const onPointerDown = (event: PointerEvent): void => {
      if (!inside(event.target)) close();
    };
    const onScroll = (event: Event): void => {
      const target = event.target;
      const trigger = triggerRef.current;
      if (
        !(target === window
        || target === document
        || (target instanceof Node && target.contains(trigger)))
        || anchorLostWhileHeldRef.current
      ) {
        return;
      }
      if (listHoldsOperator()) {
        anchorLostWhileHeldRef.current = true;
      } else if (trigger && readHeldTriggerRect(trigger)) {
        setAnchorMoves((moves) => moves + 1);
      } else {
        close();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [open, close, getCardElement, listHoldsOperator]);

  // Loading the stack can reparent the focused row into its group.
  useLayoutEffect(() => {
    const previous = focusedRow.current;
    if (!previous || previous.element.isConnected || document.activeElement !== document.body) return;
    const rows = popoverRef.current?.querySelectorAll<HTMLButtonElement>(".pr-rollup-popover__row");
    for (const row of rows ?? []) {
      if (row.dataset.prRollupUrl === previous.url) {
        row.focus();
        break;
      }
    }
  }, [stackDetails.stacks]);

  const focusRow = (index: number): void => {
    const rows = popoverRef.current?.querySelectorAll<HTMLButtonElement>(
      ".pr-rollup-popover__row",
    );
    if (!rows || rows.length === 0) return;
    rows[(index + rows.length) % rows.length]!.focus();
  };

  const openPinned = (focusFirst: boolean): void => {
    clearHoverTimer();
    cancelHoverDismiss();
    // The thread's card closes in the same update, so the two never paint together.
    showOnBridge("pinned");
    setOpenMode("pinned");
    if (focusFirst) {
      // The rows exist after this commit.
      window.requestAnimationFrame(() => focusRow(0));
    }
  };

  const handleTriggerActivate = (
    event: MouseEvent<HTMLSpanElement> | KeyboardEvent<HTMLSpanElement>,
  ): void => {
    // The row selects its thread on click; the chip opens the list instead.
    event.preventDefault();
    event.stopPropagation();
    if (openMode === "pinned") {
      dismissImmediately();
      return;
    }
    openPinned(event.type === "keydown");
  };

  // Detaching keeps the list open. Focus moves to the row that slides into
  // the detached one's place, or to the new last row.
  const detachRow = (pr: PrSummary, index: number, refocus: boolean): void => {
    if (!props.onDetach) return;
    forgetCrossedRow();
    hideRowCard();
    props.onDetach(pr);
    if (refocus) {
      window.requestAnimationFrame(() => {
        // A confirmation dialog took focus: leave it there.
        const active = document.activeElement;
        if (active && active !== document.body && !popoverRef.current?.contains(active)) {
          return;
        }
        const rows = popoverRef.current?.querySelectorAll<HTMLButtonElement>(
          ".pr-rollup-popover__row",
        );
        if (rows && rows.length > 0) rows[Math.min(index, rows.length - 1)]!.focus();
      });
    }
  };

  const handleRowKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    pr: PrSummary,
    index: number,
  ): void => {
    if (
      props.onDetach
      && (event.key === "Delete" || event.key === "Backspace")
      && !event.metaKey
      && !event.ctrlKey
      && !event.altKey
      && !event.shiftKey
    ) {
      event.preventDefault();
      detachRow(pr, index, true);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      focusRow(index + (event.key === "ArrowDown" ? 1 : -1));
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      focusRow(event.key === "Home" ? 0 : ordered.length - 1);
    } else if (event.key === "Tab") {
      // Tab steps from the rows to Detach all, when there is one.
      const detachAll = popoverRef.current?.querySelector<HTMLButtonElement>(
        ".pr-rollup-popover__detach-all",
      );
      if (!event.shiftKey && detachAll) {
        event.preventDefault();
        detachAll.focus();
        return;
      }
      leavePopover(event.shiftKey, event);
    }
  };

  // Hand focus to the chip before the rows unmount. Tab then moves on from
  // the chip; Shift+Tab stops on it.
  const leavePopover = (backwards: boolean, event: KeyboardEvent<HTMLElement>): void => {
    triggerRef.current?.focus();
    if (backwards) event.preventDefault();
    dismissImmediately();
  };

  // A right-click on a row opens that PR's menu over the list. The list is a
  // portal, but React bubbles its events to the thread row, whose own menu
  // would replace this one: claim the event. The row button takes focus
  // first, so the menu hands focus back to it when it closes, which clears
  // the outline.
  const openRowContextMenu = (event: MouseEvent<HTMLLIElement>, pr: PrSummary): void => {
    event.preventDefault();
    event.stopPropagation();
    const onOpenContextMenu = props.onOpenContextMenu;
    if (!onOpenContextMenu) return;
    clearHoverTimer();
    cancelHoverDismiss();
    forgetCrossedRow();
    hideRowCard();
    setOpenMode("pinned");
    setMenuTargetUrl(pr.url);
    const row = event.currentTarget;
    openingMenuRef.current = true;
    row.querySelector<HTMLButtonElement>(".pr-rollup-popover__row")?.focus();
    openingMenuRef.current = false;
    const rect = row.getBoundingClientRect();
    onOpenContextMenu(pr, {
      x: event.clientX,
      y: event.clientY,
      anchorTop: rect.top,
    });
  };

  const className = [
    "pr-chip",
    "pr-chip--rollup",
    ...(overflow ? ["pr-chip--overflow"] : []),
    ...(presentation ? prChipModifierClasses(presentation) : []),
  ].join(" ");
  const dotRef = presentation?.hasFailingChecksStillRunning ? statusPulseRef : undefined;

  const renderRow = (pr: PrSummary, index: number, member?: CompactStackMembership) => {
    const showRowRepoPrefix = repoPrefixed.has(pr.url)
      || listRepoPrefix?.(pr) === true
      || (!listRepoPrefix && props.needsRepoPrefix?.(pr, listPrs) === true);
    const label = prNumberLabel(pr, showRowRepoPrefix);
    const lifecycle = resolveLifecycleState(pr);
    const behind = lifecycle !== "merged"
      ? prBranchBehindLabel(driftFor(pr))
      : undefined;
    const isHeldRow = lifecycle === "open" && Boolean(member?.heldBy || isHeld(pr));
    const status = isHeldRow && !member?.heldBy ? "Held by a lower stack layer" : behind
      ? `${prStatusLabel(pr)} · ${behind}`
      : prStatusLabel(pr);
    // The time each stack sorts by, so the order reads as one.
    // It leads, so a long open status never cuts it off. A
    // finished PR's status says only that it merged or closed,
    // which the time already says; a merge queue's account of
    // the merge stays.
    const stackTime = prStackTimeLabel(pr);
    const statusLine = !stackTime
      ? status
      : lifecycle === "closed"
        || (lifecycle === "merged" && pr.mergeQueue?.state !== "merged_by_queue")
        ? stackTime
        : `${stackTime} · ${status}`;
    const { label: health, stale } = describeStackLayerHealth(member, pr);
    const accessibleStatus = member
      ? [stackLayerReadiness(pr, knownPrStatus(status), health), health].filter(Boolean).join(" · ")
      : status;
    const rowPresentation = isHeldRow ? undefined : resolvePrChipPresentation(pr);
    const rowWaitingForCi = lifecycle !== "merged" && !isHeldRow && Boolean(watchFor(pr)?.ci);
    const openRow = (): void => {
      dismissImmediately();
      props.onOpen(pr.url);
    };
    return (
      // The card and the PR menu cover the row's chip too.
      <li
        key={pr.url}
        className={["pr-rollup-popover__item", member ? "stack-display__layer" : "", menuTargetUrl === pr.url ? "is-menu-target" : ""].filter(Boolean).join(" ")}
        data-position={member?.position}
        data-stale={stale || undefined}
        onMouseEnter={(event) => {
          if (!menuTargetUrl) {
            rowCard.enterRow(pr, event.currentTarget, { x: event.clientX, y: event.clientY });
          }
        }}
        onMouseLeave={(event) => rowCard.leaveRow(event.currentTarget)}
        onContextMenu={(event) => openRowContextMenu(event, pr)}
      >
        {member ? <StackNode pr={pr} /> : null}
        <button
          type="button"
          className="pr-rollup-popover__row"
          data-pr-rollup-url={pr.url}
          aria-label={`Open ${pr.org}/${pr.repo}#${pr.number}${
            pr.title ? `, ${pr.title}` : ""
          } (${accessibleStatus}) in browser${rowWaitingForCi ? ", waiting for CI" : ""}`}
          aria-describedby={rowCard.describedBy(pr.url)}
          onFocus={(event) => {
            focusedRow.current = { url: pr.url, element: event.currentTarget };
            // Focus back from this row's own menu shows no card.
            if (!openingMenuRef.current && menuTargetUrl !== pr.url) {
              rowCard.showRowCard(pr, event.currentTarget, true);
            }
          }}
          onBlur={(event) => {
            if (event.relatedTarget) focusedRow.current = undefined;
            rowCard.blurRow(event.relatedTarget);
          }}
          onClick={openRow}
          aria-keyshortcuts={props.onDetach ? "Delete Backspace" : undefined}
          onKeyDown={(event) => handleRowKeyDown(event, pr, index)}
        >
          <span className="pr-rollup-popover__title">
            {pr.title ?? `${pr.org}/${pr.repo}`}
          </span>
          {member ? (
            <StackLayerMeta className="pr-rollup-popover__status" prefix={`${member.position}/${member.count}`}
              pr={pr} status={knownPrStatus(statusLine)} health={health} />
          ) : <span className="pr-rollup-popover__status">{statusLine}</span>}
        </button>
        {/* The chip as Mission Control draws it, ✕ included. It is
            a pointer shortcut beside the row's button, not a second
            control: its number opens the PR as the row does, and
            Delete on the row is the keyboard's detach. Its ✕ lies on
            the way to the card, so it keeps the card, as the
            standalone chip's ✕ does. */}
        <span
          aria-hidden="true"
          className={[
            "pr-chip",
            "pr-rollup-popover__chip",
            ...(rowPresentation ? prChipModifierClasses(rowPresentation) : []),
          ].join(" ")}
          onClick={openRow}
        >
          <PrChipFace
            label={label}
            repoPrefix={prChipRepoPrefix(label, showRowRepoPrefix)}
            pulse={rowPresentation?.hasFailingChecksStillRunning === true}
            queueBadge={isHeldRow ? undefined : resolvePrChipQueueBadge(pr)}
            watchingCi={rowWaitingForCi}
            hideDot={Boolean(member)}
            draft={rowPresentation?.isDraft === true}
          />
          {props.onDetach ? (
            <span
              className="pr-chip__detach"
              title={`Detach ${pr.org}/${pr.repo}#${pr.number} from thread`}
              onClick={(event) => {
                event.stopPropagation();
                detachRow(pr, index, false);
              }}
            >
              <CloseIcon size={11} aria-hidden="true" />
            </span>
          ) : null}
        </span>
      </li>
    );
  };

  return (
    <span
      className={overflow ? "thread-row__pr-overflow" : "thread-row__pr-rollup"}
      onMouseEnter={props.onHoverStart}
      onMouseLeave={props.onHoverEnd}
    >
      <span
        ref={triggerRef}
        role="button"
        tabIndex={0}
        aria-controls={open ? popoverId : undefined}
        aria-expanded={open}
        // The visible `+N PRs` leads the name (WCAG 2.5.3, label in name).
        aria-label={overflow
          ? `${overflowLabel}: ${moreCount}${countUnknown ? "+" : ""} more ${
            moreCount === 1 ? "pull request" : "pull requests"
          }${props.attachmentThread || !chipSummary ? "" : `, ${chipSummary}`}${waitingForCi ? ", waiting for CI" : ""}`
          : `${countLabel} pull requests${
            leadLabel ? `, ${leadLabel} open` : ""
          }${props.attachmentThread || !chipSummary ? "" : `, ${chipSummary}`}${waitingForCi ? ", waiting for CI" : ""}`}
        className={className}
        data-pr-rollup=""
        // Opens its own card: the thread row's card waits while the pointer is here.
        data-hover-card-trigger=""
        draggable={false}
        onClick={handleTriggerActivate}
        onDragStart={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown") {
            handleTriggerActivate(event);
          }
        }}
        onMouseEnter={(event) => {
          cancelHoverDismiss();
          if (open) {
            // On its chip the list follows the chip: the grace for a pointer
            // that slipped out of the list is over.
            clearListLeaveGrace();
            // Back on the chip of a list a scroll moved it away from while
            // held: the list is about this chip again, so it rejoins it.
            if (anchorLostWhileHeldRef.current) {
              anchorLostWhileHeldRef.current = false;
              setAnchorMoves((moves) => moves + 1);
            }
            return;
          }
          clearHoverTimer();
          // The bridge decides how long the list waits while another sidebar
          // card is up: the row's own card holds its chips, so the list takes
          // over after the usual delay, and a chip crossed on the way to
          // another card never does.
          const wait = sidebarPrCardBridge.enterTrigger(
            bridgeCardRef.current,
            event.currentTarget,
            TOOLTIP_HOVER_DELAY_MS,
          );
          listenDuringHoverDelay();
          hoverTimerRef.current = window.setTimeout(() => {
            hoverTimerRef.current = null;
            hoverDelayListenersRef.current?.();
            if (sidebarPrCardBridge.hasPinnedCard()) return;
            // Close the thread's card in this update, not after the list's first paint.
            showOnBridge("hover");
            setOpenMode((current) => current ?? "hover");
          }, wait);
        }}
        onMouseLeave={() => {
          clearHoverTimer();
          if (openMode === "hover") dismissAfterGrace();
        }}
      >
        {leadLabel ? (
          <>
            {/* The draft bar marks the lead PR, so it centers under its
                dot and number rather than the whole pill. */}
            <span className="pr-chip__lead">
              {presentation ? <span className="pr-chip__dot" aria-hidden="true" ref={dotRef} /> : null}
              <span className="pr-chip__label">
                {leadPrefix
                  ? (
                    <>
                      {leadPrefix}
                      <span className="pr-chip__number">{leadLabel.slice(leadPrefix.length)}</span>
                    </>
                  )
                  : leadLabel}
              </span>
              {presentation?.isDraft
                ? <span className="pr-chip__draft-bar" aria-hidden="true" />
                : null}
            </span>
            <span className="pr-chip__more">+{moreCount}{countUnknown ? "+" : ""}</span>
            {waitingForCi ? (
              <span className="pr-chip__watch" aria-hidden="true">
                <EyeIcon size={12} />
              </span>
            ) : null}
          </>
        ) : (
          <>
            {presentation ? <span className="pr-chip__dot" aria-hidden="true" ref={dotRef} /> : null}
            <span className="pr-chip__label">
              {overflow ? overflowLabel : incomplete || hasAnyHold ? `${countLabel} PRs` : prRollupLabel(listPrs)}
            </span>
            {waitingForCi ? (
              <span className="pr-chip__watch" aria-hidden="true">
                <EyeIcon size={12} />
              </span>
            ) : null}
            {presentation?.isDraft
              ? <span className="pr-chip__draft-bar" aria-hidden="true" />
              : null}
          </>
        )}
      </span>
      {open
        ? createPortal(
          <div
            ref={popoverRef}
            id={popoverId}
            role="group"
            aria-label={`Pull requests for ${props.threadTitle}`}
            className={position?.chipSide === "left"
              ? "pr-rollup-popover pr-rollup-popover--chips-left"
              : "pr-rollup-popover"}
            style={position
              ? { top: position.top, left: position.left, maxHeight: position.maxHeight }
              : { top: 0, left: 0, visibility: "hidden" }}
            onMouseEnter={enterList}
            onMouseMove={(event) => rowCard.trackPointer({ x: event.clientX, y: event.clientY })}
            onMouseLeave={() => {
              rowCard.leaveList();
              leaveList();
            }}
            // The heading and footer have no menu, and the thread row's
            // must not open from inside the list.
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            onFocus={() => {
              if (!openingMenuRef.current) setMenuTargetUrl(undefined);
            }}
            // Focus leaving a list whose chip moved lets go of it. A running
            // leave grace decides when the pointer lets go.
            onBlur={(event) => {
              const next = event.relatedTarget as Node | null;
              if (
                anchorLostWhileHeldRef.current
                && !pointerInListRef.current
                && listLeaveGraceRef.current === null
                && !event.currentTarget.contains(next)
                && !getCardElement()?.contains(next)
              ) {
                dismissImmediately();
              }
            }}
            onPointerDown={(event) => {
              if (event.button === 0) setMenuTargetUrl(undefined);
            }}
          >
            {position?.bridge ? (
              <div aria-hidden="true" className="tooltip-hover-bridge" style={position.bridge} />
            ) : null}
            <div className="pr-rollup-popover__head">
              <span className="pr-rollup-popover__eyebrow">
                {countLabel} pull requests
              </span>
              <span className="pr-rollup-popover__summary" role={incomplete ? "status" : undefined}>{summaryText}</span>
            </div>
            {/* A scrolled list moves the row out from under its card. */}
            <ul
              className="pr-rollup-popover__list"
              onScroll={() => {
                forgetCrossedRow();
                hideRowCard();
              }}
            >
              {entries.map((entry) => "stack" in entry ? (
                <li key={entry.stack.key} className="pr-rollup-popover__stack">
                  <StackHeading count={entry.stack.count} trunk={entry.trunk} inferred={entry.stack.inferred} grouped />
                  <ol className="stack-display__list" reversed>
                    {entry.rows.map(({ pr, member }) => renderRow(pr, orderIndices.get(pr.url)!, member))}
                    <StackTrunk trunk={entry.trunk} />
                  </ol>
                </li>
              ) : renderRow(entry, orderIndices.get(entry.url)!))}
            </ul>
            {props.onDetachAll && !incomplete && ordered.length ? (
              <div className="pr-rollup-popover__foot">
                <button
                  type="button"
                  className="pr-rollup-popover__detach-all"
                  // A diagonal move down to the card's footer crosses it:
                  // the card lasts the grace, and reaching it holds it.
                  onMouseEnter={rowCard.releaseCard}
                  onKeyDown={(event) => {
                    if (event.key !== "Tab") return;
                    if (event.shiftKey) {
                      event.preventDefault();
                      focusRow(ordered.length - 1);
                      return;
                    }
                    leavePopover(false, event);
                  }}
                  onClick={() => {
                    const prs = ordered;
                    // The chip outlives the list, so the confirmation returns
                    // focus there rather than to an unmounted button.
                    triggerRef.current?.focus();
                    dismissImmediately();
                    props.onDetachAll?.(prs);
                  }}
                >
                  Detach all
                </button>
              </div>
            ) : null}
          </div>,
          document.body,
        )
        : null}
      {rowCard.node}
    </span>
  );
}
