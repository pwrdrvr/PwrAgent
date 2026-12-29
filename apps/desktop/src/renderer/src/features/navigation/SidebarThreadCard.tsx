import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type RefObject,
} from "react";
import { measureContextWindowBudget } from "@pwragent/shared/auto-compaction";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApplicationDiscoveryCandidate } from "@pwragent/shared/contracts/settings";
import {
  buildThreadSnoozePresets,
  isThreadSnoozed,
} from "@pwragent/shared/contracts/thread-snooze";
import {
  ArchiveIcon,
  CheckIcon,
  ChevronDownIcon,
  FolderIcon,
  MoreVerticalIcon,
  PinIcon,
  TerminalIcon,
} from "../../icons";
import { AppIcon } from "../../components/AppIcon";
import { checkPeerApplicationWorkspace, readPeerApplications } from "../../lib/useDesktopApplications";
import { useEventCallback } from "../../lib/useEventCallback";
import type { NavigationContextWindows } from "../../lib/navigation-context-windows";
import { useEffectiveAutoCompactionRules } from "../../lib/context-moon-preferences";
import { getDesktopApi } from "../../lib/desktop-api";
import {
  POINTER_AIM_SETTLE_MS,
  POINTER_AIM_TRAIL,
  pointerAimsAtRect,
  type AimPoint,
} from "../../lib/pointer-aim";
import { readRendererFederationTarget } from "../../lib/federation-window";
import { isNativeDragInteractionActive } from "../../lib/native-drag-interaction";
import {
  type BridgedHoverCard,
  cardIsBesideSidebar,
  elementRect,
  sidebarAnchorRect,
  sidebarPrCardBridge,
} from "../../lib/hover-card-bridge";
import type { ResolvedThreadLink } from "../../lib/thread-links";
import { readHeldTriggerRect, useViewportTooltip, type TooltipKeep } from "../../lib/useViewportTooltip";
import { ThreadInfoCard, type ThreadInfo } from "../thread-detail/ThreadInfoCard";
import {
  readThreadInfoCost,
  threadInfoFacts,
  threadInfoMarkFacts,
  type ThreadInfoContext,
  type ThreadInfoCost,
  type ThreadInfoFact,
  type ThreadInfoRowFacts,
} from "../thread-detail/thread-info";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { useOperatorWaitsContext } from "../operator-requests/useOperatorRequests";
import { summarizeOpenItems } from "../thread-todos/open-item-summary";
import { useThreadTodoReveal } from "../thread-todos/thread-todo-reveal";
import { useThreadTodosForKey } from "../thread-todos/useThreadTodos";
import {
  readThreadDependencyIndicator,
  useThreadDependencyIndicatorsContext,
} from "../thread-dependencies/useThreadDependencyIndicators";
import { PROJECT_CARD_HOVER_DELAY_MS } from "./ProjectHeaderCard";
import type { ThreadCardOpenTarget } from "./thread-card-open-targets";
import type { ThreadCardSettleButtonState } from "./thread-card-settle";
import { useThreadCheckIn } from "./use-thread-check-in";

/** Settle / Unsettle / Wake split button and inline Snooze choices on the card. */
export type SidebarThreadCardSettleAction = {
  state: ThreadCardSettleButtonState;
  runPrimary: () => void;
  snooze: (until: number) => void;
  snoozeCustom: () => void;
};

/**
 * What the card can do for one thread. Each entry is one of the sidebar's
 * existing handlers, bound to the thread; an absent entry is an action the
 * thread does not offer (a peer's thread has no local editor).
 */
export type SidebarThreadCardActions = {
  /**
   * The row's open icons (`threadCardOpenTargets`), each opening the
   * thread's primary folder; the rest wait in the ⋯ menu's "Open in…".
   */
  open?: {
    targets: readonly ThreadCardOpenTarget[];
    run: (target: ThreadCardOpenTarget) => void;
  };
  peerTerminal?: { instanceId: string; label: string; run: (applicationId: string) => void };
  copyBranch?: () => void;
  /** Copies the primary folder's path, as the row's folder chip does. */
  copyFolder?: () => void;
  /**
   * Shows the row's own PR card: the PR's for one, the rollup for several.
   * Opens the lead PR where the row's density hides its chip.
   */
  showPullRequest?: () => void;
  pin?: { pinned: boolean; toggle: () => void };
  /** Mark read: the thread leaves Attention. */
  markRead?: () => void;
  stop?: () => void;
  /** Archives the thread, or opens the menu's two archives for a parent. */
  archive?: () => void;
  /** Settle / Unsettle / Wake split button with inline Snooze choices. */
  settle?: SidebarThreadCardSettleAction;
  /**
   * The row's own context menu. From the card's ⋮ (`from`), it hangs from
   * that button while the card stays up; otherwise from the row's ⋮ as the
   * card closes. Returns a function that closes the menu it opened.
   */
  openMenu: (from?: SidebarThreadCardMenuAnchor) => () => void;
};

/** The card's ⋮ menu: where it hangs, and who hears it close. */
export type SidebarThreadCardMenuAnchor = {
  button: HTMLElement;
  /** The menu closed: an action, Escape, a press elsewhere, or another menu. */
  onClose: () => void;
};

/** Everything the card reads about a row when it opens. */
export type SidebarThreadCardOptions = {
  contextWindows?: Pick<NavigationContextWindows, "read" | "subscribe">;
  snoozeClockNow?: number;
  readThread: (threadKey: string) => NavigationThreadSummary | undefined;
  rowFacts: (thread: NavigationThreadSummary) => ThreadInfoRowFacts;
  actionsFor: (thread: NavigationThreadSummary, row: HTMLElement) => SidebarThreadCardActions;
  /** The open thread menu's element: a press in it is a press in the card. */
  getMenuSurface?: () => HTMLElement | null;
};

export type SidebarThreadCardHandle = {
  /** The pointer entered a thread row. */
  enter: (target: HTMLElement, threadKey: string) => void;
  /** Keyboard focus reached a thread row: no hover delay. */
  focus: (target: HTMLElement, threadKey: string) => void;
  /**
   * The pointer stopped on a row it crossed toward the card: it has rested,
   * so the card moves there without a further wait while it is up.
   */
  rest: (target: HTMLElement, threadKey: string) => void;
  /** The pointer left a thread row. */
  leave: (target: HTMLElement) => void;
  /**
   * The pointer is crossing `row` on its way to the card: keep the card, and
   * hold that row's own chips too. `null` once it is no longer crossing.
   */
  hold: (row: HTMLElement | null) => void;
  hide: () => void;
  getElement: () => HTMLElement | null;
  /** A press anywhere: a card still waiting out its delay never opens. */
  cancelPending: () => void;
  /**
   * The pointer is over `row` (a thread row's target), on a chip that answers
   * for this card row, or on none (`undefined`). The card marks that row while
   * it shows `row`, so a fact reads as the one about the chip pointed at.
   */
  point: (row: HTMLElement, fact: ThreadInfoFact | undefined) => void;
};

/**
 * One hover card for every thread row in the sidebar, like the project
 * header card. It shares the sidebar's bridge, so at most one sidebar card is
 * up and a sweep swaps between them. Rows are found by delegation
 * (`useSidebarThreadCardTriggers`), so no row re-renders for the card.
 */
export const SidebarThreadCardHost = forwardRef<
  SidebarThreadCardHandle,
  { options: SidebarThreadCardOptions }
>(function SidebarThreadCardHost(props, ref) {
  const optionsRef = useRef(props.options);
  optionsRef.current = props.options;
  const bridgeCardRef = useRef<BridgedHoverCard>({ hide: () => undefined });
  // Set while the card's ⋮ menu is open: the card holds its place, pinned,
  // so the menu hanging from it never points at nothing. `close` closes it.
  const menuRef = useRef<{ close: () => void } | undefined>(undefined);
  bridgeCardRef.current.isPinned = () => menuRef.current !== undefined;
  // The same, for the card's ⋮ to show its menu open (and drop its tooltip).
  const [menuOpen, setMenuOpen] = useState(false);
  const menuOpenRef = useRef(menuOpen);
  menuOpenRef.current = menuOpen;
  const tooltip = useViewportTooltip({
    className: "pr-status-card thread-info-card sidebar-thread-card",
    placement: "beside",
    getAnchorRect: sidebarAnchorRect,
    interactive: {
      claimEscape: true,
      onPointerEnter: () => sidebarPrCardBridge.enterCard(bridgeCardRef.current),
      onPointerLeave: () => {
        if (!menuRef.current) sidebarPrCardBridge.leaveCard(bridgeCardRef.current);
      },
      getNestedSurface: () => menuRef.current ? optionsRef.current.getMenuSurface?.() ?? null : null,
      // The card opens past the sidebar, level with the row; the strip
      // fills the gap so the way there crosses no other card's trigger.
      bridge: true,
    },
  });
  const {
    cancelPendingDelay,
    getElement,
    hide,
    show,
    showAfterDelay,
    tooltipId,
    update,
    visible,
  } = tooltip;
  // Another card taking over also ends a wait on the host's own timer.
  bridgeCardRef.current.hide = () => {
    cancelSwap();
    hide();
  };
  bridgeCardRef.current.getRect = () => elementRect(getElement());
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  // Set while the hover delay runs. The tooltip cancels its own delay on a
  // press too, but only once an effect has attached its listeners: a press
  // in the same frame as the pointer's arrival (a quick click) beats it.
  const pendingRef = useRef(false);
  if (visible) pendingRef.current = false;
  const [shown, setShown] = useState<{ threadKey: string; row: HTMLElement }>();
  // The card row a pointed-at chip answers for, and the thread row it is on:
  // a row crossed on the way to another row's card marks nothing there.
  // `arrivals` counts changes, so the glow replays each time.
  const [pointed, setPointed] = useState<{
    row?: HTMLElement;
    fact?: ThreadInfoFact;
    arrivals: number;
  }>({ arrivals: 0 });
  // Authoritative latest pointed chip. Updated without calling `setPointed`
  // while no card is visible so scrolling across rows commits nothing, then
  // read directly when a card opens.
  const pointedRef = useRef(pointed);
  // The row whose card is up (or about to be): its own chips are on the way
  // to the card, so crossing one keeps this card (`HoverCardBridge.holds`).
  const heldRowRef = useRef<HTMLElement | null>(null);
  // The row the card is showing for: another row is a swap (`showsFor`).
  const shownRowRef = useRef<HTMLElement | null>(null);
  bridgeCardRef.current.showsFor = (trigger) => shownRowRef.current === trigger;
  // A move to another row while the card is up waits here, not in the
  // tooltip's delay, which would re-anchor the visible card at once.
  const swapTimerRef = useRef<number | undefined>(undefined);
  // The listeners a wait on that timer arms. With no card up: Escape, a
  // scroll under the row, or the window losing focus or size ends it, as
  // they end the tooltip's own delay. With a card up for another row: a
  // scroll that leaves the pointer resting on this row swaps at once, since
  // the card is letting go of the row it showed.
  const waitListenersRef = useRef<(() => void) | undefined>(undefined);
  const cancelSwap = (): void => {
    window.clearTimeout(swapTimerRef.current);
    swapTimerRef.current = undefined;
    waitListenersRef.current?.();
    cancelPendingDelay();
  };
  useEffect(() => {
    if (visible) return;
    // A card that closed (Escape, a scroll, the window losing focus) takes
    // its menu with it.
    const menu = menuRef.current;
    menuRef.current = undefined;
    setMenuOpen(false);
    menu?.close();
    window.clearTimeout(swapTimerRef.current);
    swapTimerRef.current = undefined;
    waitListenersRef.current?.();
    // A card opened again (by keyboard, say) marks nothing until pointed at.
    const current = pointedRef.current;
    if (current.fact !== undefined) {
      const cleared = { arrivals: current.arrivals };
      pointedRef.current = cleared;
      setPointed(cleared);
    }
  }, [visible]);
  useEffect(() => () => {
    window.clearTimeout(swapTimerRef.current);
    waitListenersRef.current?.();
  }, []);
  const crossingRowRef = useRef<HTMLElement | null>(null);
  bridgeCardRef.current.holds = (trigger) =>
    Boolean(heldRowRef.current?.contains(trigger) || crossingRowRef.current?.contains(trigger));

  const openMenu = (actions: SidebarThreadCardActions, button: HTMLElement): void => {
    const held: { close: () => void } = { close: () => undefined };
    menuRef.current = held;
    setMenuOpen(true);
    held.close = actions.openMenu({
      button,
      onClose: () => {
        if (menuRef.current !== held) return;
        menuRef.current = undefined;
        setMenuOpen(false);
        // The pointer back in the card keeps it; anywhere else, it goes with its menu.
        if (!getElement()?.matches(":hover")) hide();
      },
    });
  };

  const content = (threadKey: string, row: HTMLElement): ReactElement | null => {
    const thread = optionsRef.current.readThread(threadKey);
    if (!thread) return null;
    const actions = optionsRef.current.actionsFor(thread, row);
    return (
      <SidebarThreadCardContent
        key={threadKey}
        threadKey={threadKey}
        contextWindows={optionsRef.current.contextWindows}
        snoozeClockNow={optionsRef.current.snoozeClockNow}
        thread={thread}
        facts={optionsRef.current.rowFacts(thread)}
        actions={actions}
        onOpenMenu={(button) => openMenu(actions, button)}
        menuOpen={menuOpenRef.current}
        pointedFact={pointedRef.current.row === row ? pointedRef.current.fact : undefined}
        pointedPulse={pointedRef.current.arrivals % 2 ? "odd" : "even"}
        onDone={hide}
        onLayoutChange={redraw}
        onPeerApplicationsReady={redraw}
      />
    );
  };

  // A live row update, an expanded Snooze list, or a newly available terminal
  // may change the size. Keep the mounted card and re-measure its placement.
  const redraw = useEventCallback((keep?: TooltipKeep) => {
    if (!visible || !shown) return;
    const next = content(shown.threadKey, shown.row);
    if (next) update(next, keep ? { keep } : undefined);
    else hide();
  });
  useEffect(() => { redraw(); }, [props.options, pointed, shown, visible, menuOpen, redraw]);

  // The row's card is its description while it is up.
  useEffect(() => {
    const row = shown?.row.querySelector<HTMLElement>(".thread-row__open");
    if (!visible || !row) return;
    row.setAttribute("aria-describedby", tooltipId);
    return () => row.removeAttribute("aria-describedby");
  }, [shown, tooltipId, visible]);

  useEffect(() => {
    const card = bridgeCardRef.current;
    if (visible) sidebarPrCardBridge.shown(card);
    else sidebarPrCardBridge.hidden(card);
  }, [visible]);
  useEffect(() => {
    const card = bridgeCardRef.current;
    return () => sidebarPrCardBridge.hidden(card);
  }, []);

  useImperativeHandle(ref, () => {
    const open = (target: HTMLElement, threadKey: string, delayed: boolean): void => {
      // A dragged row passes over others; none of them is being asked about.
      // Nor does a row the pointer crosses while the card's menu is open.
      if (isNativeDragInteractionActive() || menuRef.current) return;
      cancelSwap();
      if (!optionsRef.current.readThread(threadKey)) return;
      const card = bridgeCardRef.current;
      // Focus opens at once; a pointer waits as long as the bridge says, so a
      // row crossed on the way to another sidebar card never takes it, and
      // neither does a row the pointer only slides across.
      const wait = sidebarPrCardBridge.enterTrigger(card, target, PROJECT_CARD_HOVER_DELAY_MS);
      const trackRow = (): void => {
        shownRowRef.current = target;
        heldRowRef.current = target.closest(ROW_SELECTOR) ?? target;
        crossingRowRef.current = null;
      };
      const commitRow = (): void => {
        trackRow();
        setShown({ threadKey, row: target });
      };
      if (!delayed || wait === 0) {
        const node = content(threadKey, target);
        if (!node) return;
        commitRow();
        show(target, node);
        return;
      }
      if (visibleRef.current) {
        // Up for another row: it stays there until the pointer rests here.
        const onScroll = (event: Event): void => {
          const scrolled = event.target;
          if (!(scrolled === window || scrolled === document || (scrolled instanceof Node && scrolled.contains(target)))) {
            return;
          }
          if (!readHeldTriggerRect(target)) return;
          cancelSwap();
          // Re-arm on a delay instead of mounting synchronously inside scroll:
          // continuous scrolling across rows mounts no intermediate cards, while
          // a scroll that settles with the pointer still on this row opens it.
          // Do not overwrite `shownRowRef` until the new card actually mounts
          // (the previous card may still be finishing its leave grace).
          heldRowRef.current = target.closest(ROW_SELECTOR) ?? target;
          crossingRowRef.current = null;
          sidebarPrCardBridge.delaying(card);
          pendingRef.current = true;
          showAfterDelay(target, () => {
            const next = target.isConnected ? content(threadKey, target) : null;
            if (next) {
              commitRow();
              sidebarPrCardBridge.takeOver(card);
            }
            return next;
          }, wait);
        };
        window.addEventListener("scroll", onScroll, true);
        waitListenersRef.current = () => {
          waitListenersRef.current = undefined;
          window.removeEventListener("scroll", onScroll, true);
        };
        swapTimerRef.current = window.setTimeout(() => {
          swapTimerRef.current = undefined;
          waitListenersRef.current?.();
          const next = target.isConnected ? content(threadKey, target) : null;
          // Render state lags a card that took over this frame; the bridge does not.
          if (!next || !visibleRef.current || !sidebarPrCardBridge.isShowing(card)) return;
          commitRow();
          show(target, next);
          sidebarPrCardBridge.keep(card);
        }, wait);
        return;
      }
      if (sidebarPrCardBridge.headsForOther(card)) {
        // On the way to another card beside the sidebar (a chip's card or
        // PR list, across the rest of this row): wait on the host's timer,
        // which leaving, a press, Escape, a scroll, or the window losing
        // focus or size cancels, and ask again when it ends. The row takes the card only once the pointer stops or turns
        // away, however slowly it crosses.
        trackRow();
        sidebarPrCardBridge.delaying(card);
        pendingRef.current = true;
        const stop = (): void => {
          pendingRef.current = false;
          cancelSwap();
        };
        const onKeyDown = (event: KeyboardEvent): void => {
          if (event.key === "Escape") stop();
        };
        const onScroll = (event: Event): void => {
          const scrolled = event.target;
          if (scrolled === window || scrolled === document || (scrolled instanceof Node && scrolled.contains(target))) {
            stop();
          }
        };
        window.addEventListener("keydown", onKeyDown, true);
        window.addEventListener("scroll", onScroll, true);
        window.addEventListener("blur", stop);
        window.addEventListener("resize", stop);
        waitListenersRef.current = () => {
          waitListenersRef.current = undefined;
          window.removeEventListener("keydown", onKeyDown, true);
          window.removeEventListener("scroll", onScroll, true);
          window.removeEventListener("blur", stop);
          window.removeEventListener("resize", stop);
        };
        const approach = (ms: number): void => {
          swapTimerRef.current = window.setTimeout(() => {
            swapTimerRef.current = undefined;
            if (sidebarPrCardBridge.headsForOther(card)) {
              approach(POINTER_AIM_SETTLE_MS);
              return;
            }
            waitListenersRef.current?.();
            pendingRef.current = false;
            const next = target.isConnected ? content(threadKey, target) : null;
            if (!next) return;
            commitRow();
            sidebarPrCardBridge.takeOver(card);
            show(target, next);
          }, ms);
        };
        approach(wait);
        return;
      }
      trackRow();
      // The tooltip's own delay, so a press, scroll or Escape cancels it; a
      // chip's card shown meanwhile cancels it through the bridge.
      sidebarPrCardBridge.delaying(bridgeCardRef.current);
      pendingRef.current = true;
      showAfterDelay(target, () => {
        const node = target.isConnected ? content(threadKey, target) : null;
        if (node) {
          commitRow();
          sidebarPrCardBridge.takeOver(bridgeCardRef.current);
        }
        return node;
      }, wait);
    };
    return {
      enter: (target, threadKey) => open(target, threadKey, true),
      focus: (target, threadKey) => open(target, threadKey, false),
      // Only a card still up skips the delay: one closed meanwhile (Escape,
      // blur) opens again like any other hover.
      rest: (target, threadKey) => open(target, threadKey, !visibleRef.current),
      leave: (target) => {
        cancelSwap();
        if (menuRef.current) return;
        if (visibleRef.current && cardIsBesideSidebar(getElement(), target)) {
          sidebarPrCardBridge.leaveTrigger(bridgeCardRef.current);
          return;
        }
        hide();
      },
      hold: (row) => {
        crossingRowRef.current = row;
        if (row) sidebarPrCardBridge.keep(bridgeCardRef.current);
      },
      hide: () => {
        cancelSwap();
        // Focus leaving the row for the card's menu keeps the card.
        if (menuRef.current) return;
        hide();
      },
      getElement,
      point: (row, fact) => {
        const current = pointedRef.current;
        if (current.row === row && current.fact === fact) return;
        const next = { row, fact, arrivals: current.arrivals + 1 };
        pointedRef.current = next;
        if (visibleRef.current) {
          setPointed(next);
        }
      },
      cancelPending: () => {
        cancelSwap();
        if (!pendingRef.current) return;
        pendingRef.current = false;
        if (!visibleRef.current) hide();
      },
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cancelPendingDelay, getElement, hide, show, showAfterDelay]);

  return <>{tooltip.tooltipNode}</>;
});

const ROW_SELECTOR = ".thread-row-shell[data-thread-key]";

/** A control inside a row that opens its own card: a PR chip, a stack tag, the PR rollup. */
const NESTED_CARD_TRIGGER_SELECTOR = "[data-hover-card-trigger]";

function inNestedCardTrigger(node: EventTarget | null): boolean {
  return node instanceof Element && node.closest(NESTED_CARD_TRIGGER_SELECTOR) !== null;
}

/** Keys that move focus between rows: Tab, and the list's own keys. */
const NAVIGATION_KEYS = new Set(["Tab", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);

function rowShellOf(node: EventTarget | null): HTMLElement | null {
  return node instanceof Element ? node.closest<HTMLElement>(ROW_SELECTOR) : null;
}

/** The element a row's card anchors to: the row's card body. */
function rowTarget(shell: HTMLElement): HTMLElement {
  return shell.querySelector<HTMLElement>(":scope > .thread-row") ?? shell;
}

/**
 * Opens the card for whichever thread row the pointer or keyboard reaches
 * under `root`. Pointer movement inside one row is not a new entry; a row's
 * nested controls (PR chips, the pin) open their own cards or tooltips over
 * it. A row crossed while the pointer heads for the open card (the safe
 * triangle, `pointerAimsAtRect`) is on the way, not a destination: it takes
 * the card once the pointer stops there, or like any other row (after the
 * swap rest) once it turns away. Focus opens the card only when the operator moved it there with a
 * navigation key: a click focuses the row on its way to opening the thread,
 * and focus handed back after a rename or a menu is not an arrival.
 */
export function useSidebarThreadCardTriggers(
  root: RefObject<HTMLElement | null>,
  card: RefObject<SidebarThreadCardHandle | null>,
): void {
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    // Set by a navigation key, cleared by any other key or a press.
    let navigating = false;
    // Recent pointer samples, and a row crossed on the way to the card.
    const trail: AimPoint[] = [];
    let hovered: HTMLElement | null = null;
    let crossed: HTMLElement | undefined;
    let aimTimer: number | undefined;
    const enterRow = (shell: HTMLElement, rested = false): void => {
      const key = shell.dataset.threadKey;
      if (!key) return;
      if (rested) card.current?.rest(rowTarget(shell), key);
      else card.current?.enter(rowTarget(shell), key);
    };
    const forgetCrossed = (): void => {
      window.clearTimeout(aimTimer);
      aimTimer = undefined;
      if (crossed) card.current?.hold(null);
      crossed = undefined;
    };
    // `rested`: the pointer stopped on the crossed row, rather than turned away.
    const settleCrossed = (rested: boolean): void => {
      const row = crossed;
      forgetCrossed();
      if (row?.isConnected && row === hovered) enterRow(row, rested);
    };
    const waitToSettle = (): void => {
      window.clearTimeout(aimTimer);
      aimTimer = window.setTimeout(() => settleCrossed(true), POINTER_AIM_SETTLE_MS);
    };
    // Measured from the oldest recent sample, so one jittery move does not decide it.
    const aimsAtCard = (point: AimPoint): boolean => {
      const from = trail[0];
      const box = card.current?.getElement()?.getBoundingClientRect();
      return Boolean(from && box && box.width > 0 && pointerAimsAtRect(from, point, box));
    };
    const onMouseMove = (event: MouseEvent): void => {
      const point = { x: event.clientX, y: event.clientY };
      if (crossed) {
        if (aimsAtCard(point)) waitToSettle();
        else settleCrossed(false);
      }
      trail.push(point);
      if (trail.length > POINTER_AIM_TRAIL) trail.shift();
    };
    const onMouseOver = (event: MouseEvent): void => {
      const shell = rowShellOf(event.target);
      if (!shell) return;
      // Which of the card's rows the chip under the pointer is about.
      const chip = event.target instanceof Element
        ? event.target.closest<HTMLElement>("[data-card-fact]")
        : null;
      card.current?.point(
        rowTarget(shell),
        chip && shell.contains(chip) ? chip.dataset.cardFact as ThreadInfoFact : undefined,
      );
      if (shell === rowShellOf(event.relatedTarget)) {
        // Back on the row from one of its own chips: the chip's card took
        // over from (or cancelled) this row's card, so ask for it again.
        if (crossed === shell) return;
        const fromChip = inNestedCardTrigger(event.relatedTarget);
        const toChip = inNestedCardTrigger(event.target);
        if (fromChip && !toChip) {
          enterRow(shell);
        } else if (toChip && !fromChip) {
          // Onto one of its chips: the chip's card is what the pointer is
          // asking about, so the row's card still waiting never opens over it.
          card.current?.cancelPending();
        }
        return;
      }
      hovered = shell;
      if (aimsAtCard({ x: event.clientX, y: event.clientY })) {
        crossed = shell;
        card.current?.hold(shell);
        waitToSettle();
        return;
      }
      forgetCrossed();
      // Arriving straight on one of its chips (a fast move, or back from the
      // chip's own card) asks about the chip; the row's card waits until the
      // pointer moves off the chip onto the row.
      if (inNestedCardTrigger(event.target)) return;
      enterRow(shell);
    };
    const onMouseOut = (event: MouseEvent): void => {
      const shell = rowShellOf(event.target);
      if (!shell || shell === rowShellOf(event.relatedTarget)) return;
      if (!rowShellOf(event.relatedTarget)) hovered = null;
      if (crossed === shell) forgetCrossed();
      card.current?.leave(rowTarget(shell));
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      navigating = NAVIGATION_KEYS.has(event.key);
    };
    const onPointerDown = (): void => {
      navigating = false;
      card.current?.cancelPending();
    };
    const onFocusIn = (event: FocusEvent): void => {
      const target = event.target;
      if (!navigating || !(target instanceof HTMLElement) || !target.matches(".thread-row__open")) return;
      const shell = rowShellOf(target);
      const key = shell?.dataset.threadKey;
      if (shell && key) card.current?.focus(rowTarget(shell), key);
    };
    const onFocusOut = (event: FocusEvent): void => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.matches(".thread-row__open")) return;
      const next = event.relatedTarget;
      // Focus moving into the card (a press on one of its buttons) keeps it.
      const shown = card.current?.getElement();
      if (!shown || (next instanceof Node && shown.contains(next))) return;
      card.current?.hide();
    };
    element.addEventListener("mousemove", onMouseMove);
    element.addEventListener("mouseover", onMouseOver);
    element.addEventListener("mouseout", onMouseOut);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    element.addEventListener("focusin", onFocusIn);
    element.addEventListener("focusout", onFocusOut);
    return () => {
      forgetCrossed();
      element.removeEventListener("mousemove", onMouseMove);
      element.removeEventListener("mouseover", onMouseOver);
      element.removeEventListener("mouseout", onMouseOut);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      element.removeEventListener("focusin", onFocusIn);
      element.removeEventListener("focusout", onFocusOut);
    };
  }, [card, root]);
}

function SidebarThreadCardContent(props: {
  threadKey: string;
  contextWindows?: SidebarThreadCardOptions["contextWindows"];
  snoozeClockNow?: number;
  thread: NavigationThreadSummary;
  facts: ThreadInfoRowFacts;
  onLayoutChange: (keep?: TooltipKeep) => void;
  onPeerApplicationsReady: () => void;
  actions: SidebarThreadCardActions;
  pointedFact?: ThreadInfoFact;
  pointedPulse?: "odd" | "even";
  onDone: () => void;
  onOpenMenu: (button: HTMLElement) => void;
  menuOpen: boolean;
}): ReactElement {
  const { thread, threadKey, contextWindows, actions, onDone } = props;
  const effectiveRules = useEffectiveAutoCompactionRules();
  const subscribe = useCallback((notify: () => void) =>
    contextWindows?.subscribe(threadKey, notify) ?? (() => {}), [contextWindows, threadKey]);
  const rawContext = useSyncExternalStore(
    subscribe,
    () => contextWindows?.read(threadKey, thread.contextWindow) ?? props.facts.context,
  );
  const ownedElsewhere = !props.facts.machine.local
    || Boolean(thread.federation?.ref)
    || Boolean(readRendererFederationTarget());
  const context = useMemo((): ThreadInfoContext | undefined => {
    if (!rawContext || rawContext.modelContextWindow <= 0) return rawContext;
    const measured = measureContextWindowBudget({
      usedTokens: rawContext.totalTokens,
      reportedContextWindow: rawContext.modelContextWindow,
      effectiveRules,
      backend: thread.source,
      model: thread.model,
      ownedElsewhere,
    });
    return {
      totalTokens: measured.usedTokens,
      modelContextWindow: measured.effectiveContextWindow,
      ...(measured.budget ? { compactAtPercent: measured.budget.compactAtPercent } : {}),
    };
  }, [effectiveRules, ownedElsewhere, rawContext, thread.model, thread.source]);

  const target = thread.federation?.ref.target;
  const instanceId = target?.scope === "remote" ? target.instanceId : undefined;
  const instanceLabel = thread.federation?.instanceLabel;
  const link = useMemo((): ResolvedThreadLink => ({
    backend: thread.source,
    threadId: thread.id,
    title: thread.title,
    ...(instanceId ? { instanceId, ...(instanceLabel ? { instanceLabel } : {}) } : {}),
  }), [instanceId, instanceLabel, thread.id, thread.source, thread.title]);
  const peerId = actions.peerTerminal?.instanceId;
  const folderPath = props.facts.folders[0]?.path;
  const api = getDesktopApi();
  const [verified, setVerified] = useState<{
    peerId: string;
    folderPath: string;
    terminal: DesktopApplicationDiscoveryCandidate;
  }>();
  const { onPeerApplicationsReady } = props;
  useEffect(() => {
    setVerified(undefined);
    if (!peerId || !folderPath || !api?.applicationWorkspaceExists || !api.readApplications) return;
    let current = true;
    void readPeerApplications(api.readApplications, peerId).then((applications) => {
      if (!current) return;
      const terminal = applications.terminals.find((app) => app.canOpenWorkspace && app.id === applications.preferredTerminalId.value)
        ?? applications.terminals.find((app) => app.canOpenWorkspace);
      if (!terminal) return;
      return checkPeerApplicationWorkspace(api.applicationWorkspaceExists!, peerId, folderPath).then((exists) => {
        if (!current || exists !== true) return;
        setVerified({ peerId, folderPath, terminal });
        onPeerApplicationsReady();
      });
    }).catch(() => { /* An offline or older owner cannot confirm a usable launch target. */ });
    return () => { current = false; };
  }, [api, peerId, folderPath, onPeerApplicationsReady]);
  const cost = useThreadCardCost(thread);
  // What the row's to-dos chip counts, so the card says it in place of the
  // chip's tooltip.
  const itemThreadKey = threadSummaryIdentityKey(thread);
  const openTodos = useThreadTodosForKey(itemThreadKey);
  const waitsContext = useOperatorWaitsContext();
  const waits = waitsContext?.waitsByThreadKey.get(itemThreadKey);
  const todos = useMemo(
    () => summarizeOpenItems(waits ?? [], openTodos, waitsContext?.seenKeys),
    [openTodos, waits, waitsContext?.seenKeys],
  );
  const revealTodos = useThreadTodoReveal();
  // The row's Continue After chip, said in place of its tooltip.
  const dependencies = useThreadDependencyIndicatorsContext();
  const dependency = readThreadDependencyIndicator(dependencies, thread);
  const manageContinueAfter = dependencies?.open;
  const checkIn = useThreadCheckIn(thread);
  const info: ThreadInfo = { facts: threadInfoFacts(thread), factsState: "ready", cost };
  const now = props.snoozeClockNow ?? Date.now();
  const settled = thread.settledAt !== undefined;
  const snoozed = !settled && isThreadSnoozed(thread, now);
  return (
    <ThreadInfoCard
      link={link}
      label={thread.title}
      info={info}
      row={{
        ...props.facts,
        context,
        ...(settled ? { settled: true } : {}),
        ...(snoozed ? { snoozed: true } : {}),
        ...(todos ? { todos } : {}),
        ...threadInfoMarkFacts(thread, { dependency, checkIn, now }),
      }}
      pointedFact={props.pointedFact}
      pointedPulse={props.pointedPulse}
      onShowTodos={revealTodos
        ? () => {
            // As the row's chip does: open the thread with its cards in view.
            onDone();
            revealTodos(thread);
          }
        : undefined}
      onManageContinueAfter={manageContinueAfter
        ? () => {
            // As the row's chip does: the dialog takes over from the card.
            onDone();
            manageContinueAfter(thread);
          }
        : undefined}
      onCopyBranch={actions.copyBranch}
      onCopyFolder={actions.copyFolder}
      onOpenPullRequest={actions.showPullRequest
        ? () => {
            // Several PRs open the row's rollup card, which pins on its own;
            // one PR's card takes this one's place through the bridge.
            if (props.facts.pr?.more) onDone();
            actions.showPullRequest?.();
          }
        : undefined}
      actions={(
        <ThreadCardActions
          actions={actions}
          terminal={verified && verified.peerId === peerId && verified.folderPath === folderPath ? verified.terminal : undefined}
          running={info.facts?.running === true}
          snoozeClockNow={props.snoozeClockNow}
          onLayoutChange={props.onLayoutChange}
          onDone={onDone}
          onOpenMenu={props.onOpenMenu}
          menuOpen={props.menuOpen}
        />
      )}
    />
  );
}

/** One stored-totals read when the card opens, shared with the chip cards' cache. */
function useThreadCardCost(thread: NavigationThreadSummary): ThreadInfoCost | { state: "idle" } {
  const api = getDesktopApi();
  const [cost, setCost] = useState<ThreadInfoCost | { state: "idle" }>(
    api?.readThreadFamilyPricing ? { state: "loading" } : { state: "unavailable" },
  );
  const target = thread.federation?.ref.target;
  const ownerId = target?.scope === "remote" ? target.instanceId : undefined;
  useEffect(() => {
    if (!api?.readThreadFamilyPricing) return;
    let current = true;
    const windowTarget = readRendererFederationTarget();
    const owner = ownerId ? { scope: "remote" as const, instanceId: ownerId } : windowTarget;
    void readThreadInfoCost(api, { backend: thread.source, threadId: thread.id }, owner)
      .then((next) => { if (current) setCost(next); });
    return () => { current = false; };
  }, [api, ownerId, thread.id, thread.source]);
  return cost;
}

function ThreadCardActions(props: {
  actions: SidebarThreadCardActions;
  terminal?: DesktopApplicationDiscoveryCandidate;
  running: boolean;
  snoozeClockNow?: number;
  onLayoutChange: (keep?: TooltipKeep) => void;
  onDone: () => void;
  onOpenMenu: (button: HTMLElement) => void;
  menuOpen: boolean;
}): ReactElement {
  const { actions, onDone } = props;
  const { open, peerTerminal, settle } = actions;
  const { terminal } = props;
  return (
    // Pointer shortcuts, out of the Tab order like the project card's: the
    // keyboard reaches each one from the row's own menu.
    <div
      className={settle ? "sidebar-thread-card__footer sidebar-thread-card__footer--settle" : "sidebar-thread-card__footer"}
      aria-hidden="true"
    >
      {settle ? (
        <ThreadCardSettleSplit
          settle={settle}
          snoozeClockNow={props.snoozeClockNow}
          onLayoutChange={props.onLayoutChange}
          onDone={onDone}
        />
      ) : null}
      <div className="sidebar-thread-card__actions" aria-hidden="true">
        {peerTerminal && terminal ? (
          <CardIconButton
            label={peerTerminal.label}
            onClick={() => {
              onDone();
              peerTerminal.run(terminal.id);
            }}
          >
            <AppIcon application={terminal} className="sidebar-thread-card__app-icon" size={16} />
          </CardIconButton>
        ) : null}
        {open?.targets.map((target) => (
          <CardIconButton
            key={target.id}
            label={target.label}
            onClick={() => {
              onDone();
              open.run(target);
            }}
          >
            <OpenTargetIcon target={target} />
          </CardIconButton>
        ))}
        <span className="sidebar-thread-card__actions-spacer" />
        {actions.pin ? (
          <CardIconButton
            label={actions.pin.pinned ? "Unpin thread" : "Pin thread"}
            pressed={actions.pin.pinned}
            onClick={actions.pin.toggle}
          >
            <PinIcon size={14} aria-hidden="true" />
          </CardIconButton>
        ) : null}
        {props.running && actions.stop ? (
          <CardIconButton
            label="Stop"
            onClick={() => {
              onDone();
              actions.stop?.();
            }}
          >
            <svg width="14" height="14" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
              <rect x="2" y="2" width="8" height="8" rx="1" />
            </svg>
          </CardIconButton>
        ) : null}
        {!props.running && actions.markRead ? (
          <CardIconButton
            label="Mark read"
            onClick={() => {
              onDone();
              actions.markRead?.();
            }}
          >
            <CheckIcon size={14} aria-hidden="true" />
          </CardIconButton>
        ) : null}
        {!props.running && actions.archive ? (
          <CardIconButton
            label="Archive thread"
            onClick={() => {
              actions.archive?.();
              onDone();
            }}
          >
            <ArchiveIcon size={14} aria-hidden="true" />
          </CardIconButton>
        ) : null}
        <CardIconButton
          label="More thread actions"
          menu={{ open: props.menuOpen }}
          onClick={(event) => {
            // As the row's ⋮ does: the click that opens the menu must not
            // reach the window, where a click closes it.
            event.stopPropagation();
            props.onOpenMenu(event.currentTarget);
          }}
        >
          <MoreVerticalIcon size={14} aria-hidden="true" />
        </CardIconButton>
      </div>
    </div>
  );
}

/**
 * The hover card's Settle / Unsettle / Wake split button with inline Snooze
 * choices. Like `PrCardMergeControl`, the choices expand inside the card so
 * the pointer never leaves the hover card and closes it.
 */
function ThreadCardSettleSplit(props: {
  settle: SidebarThreadCardSettleAction;
  snoozeClockNow?: number;
  onLayoutChange: (keep?: TooltipKeep) => void;
  onDone: () => void;
}): ReactElement {
  const { settle, onLayoutChange, onDone } = props;
  const { state } = settle;
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const heldRowTop = useRef<number | undefined>(undefined);
  const firstLayout = useRef(true);

  useLayoutEffect(() => {
    if (firstLayout.current) {
      firstLayout.current = false;
      return;
    }
    const row = rowRef.current;
    const top = heldRowTop.current;
    heldRowTop.current = undefined;
    onLayoutChange(row && top !== undefined ? { element: row, top } : undefined);
  }, [snoozeOpen, onLayoutChange]);

  const toggleSnooze = (): void => {
    if (!state.snoozeEnabled) return;
    heldRowTop.current = rowRef.current?.getBoundingClientRect().top;
    setSnoozeOpen((open) => !open);
  };

  const presets = snoozeOpen ? buildThreadSnoozePresets(props.snoozeClockNow ?? Date.now()) : [];

  return (
    <>
      <div ref={rowRef} className="sidebar-thread-card__settle-row">
        {state.statusNote ? (
          <span
            className={`sidebar-thread-card__settle-note sidebar-thread-card__settle-note--${state.kind}`}
          >
            {state.statusNote}
          </span>
        ) : null}
        <div
          className={`sidebar-thread-card__settle-split sidebar-thread-card__settle-split--${state.kind}${
            snoozeOpen ? " is-open" : ""
          }`}
          data-settle-state={state.kind}
        >
          <button
            aria-disabled={state.primaryDisabled || undefined}
            className={`sidebar-thread-card__settle-primary tooltip-target${
              state.primaryDisabled ? " is-disabled" : ""
            }`}
            data-tooltip={state.primaryTooltip}
            tabIndex={-1}
            type="button"
            onClick={(event) => {
              if (state.primaryDisabled) {
                event.preventDefault();
                return;
              }
              settle.runPrimary();
              onDone();
            }}
          >
            {state.primaryLabel}
          </button>
          {state.snoozeEnabled ? (
            <button
              aria-expanded={snoozeOpen}
              aria-label={state.snoozeTooltip}
              className="sidebar-thread-card__settle-caret tooltip-target"
              data-tooltip={state.snoozeTooltip}
              tabIndex={-1}
              type="button"
              onClick={toggleSnooze}
            >
              <ChevronDownIcon size={12} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>
      {snoozeOpen && state.snoozeEnabled ? (
        <div className="sidebar-thread-card__snooze-list" data-testid="thread-card-snooze-choices">
          <span className="pr-status-card__section-title">Snooze until</span>
          {presets.map((preset) => (
            <button
              key={preset.id}
              className="sidebar-thread-card__snooze-choice"
              tabIndex={-1}
              type="button"
              onClick={() => {
                settle.snooze(preset.until);
                onDone();
              }}
            >
              <span className="sidebar-thread-card__snooze-label">{preset.label}</span>
              <span className="sidebar-thread-card__snooze-detail">{preset.detail}</span>
            </button>
          ))}
          <button
            className="sidebar-thread-card__snooze-choice sidebar-thread-card__snooze-choice--custom"
            tabIndex={-1}
            type="button"
            onClick={() => {
              onDone();
              settle.snoozeCustom();
            }}
          >
            <span className="sidebar-thread-card__snooze-label">Custom time…</span>
          </button>
        </div>
      ) : null}
    </>
  );
}

/** One 28px icon in the card's row, named by its tooltip. */
function CardIconButton(props: {
  label: string;
  pressed?: boolean;
  /** Opens a menu: while it is open, the button says so and drops its tooltip. */
  menu?: { open: boolean };
  onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  children: ReactElement;
}): ReactElement {
  return (
    <button
      aria-label={props.label}
      {...(props.pressed === undefined ? {} : { "aria-pressed": props.pressed })}
      {...(props.menu ? { "aria-haspopup": "menu" as const, "aria-expanded": props.menu.open } : {})}
      className={`sidebar-thread-card__icon tooltip-target${props.pressed || props.menu?.open ? " is-on" : ""}`}
      data-tooltip={props.menu?.open ? undefined : props.label}
      tabIndex={-1}
      type="button"
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

/** An app's own icon, as the composer's launchers show it, or the kind's glyph. */
export function OpenTargetIcon(props: { target: ThreadCardOpenTarget }): ReactElement {
  const { target } = props;
  if (target.kind === "application") {
    return <AppIcon application={target.application} className="sidebar-thread-card__app-icon" size={16} />;
  }
  if (target.kind === "integrated-terminal") return <TerminalIcon size={14} aria-hidden="true" />;
  return <FolderIcon size={14} aria-hidden="true" />;
}
