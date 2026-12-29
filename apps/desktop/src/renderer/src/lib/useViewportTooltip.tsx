import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { recordRendererUpdate, RendererUpdateEvent } from "./renderer-update-diagnostics";
import {
  isNativeDragInteractionActive,
  subscribeNativeDragInteraction,
} from "./native-drag-interaction";
import {
  anchorRectsMatch,
  observeTooltipAnchor,
  type TooltipAnchorObserver,
} from "./observe-tooltip-anchor";
import { PathWrappingText } from "./path-wrapping-text";
import {
  anchoredTooltipPosition,
  belowTooltipPosition,
  besideTooltipPosition,
  TOOLTIP_GAP,
  tooltipBridgeRect,
  tooltipBoundsWidth,
  tooltipHorizontalRange,
  TOOLTIP_VIEWPORT_PADDING,
} from "./tooltip-placement";
import { HOVER_TRANSITION_GRACE_MS } from "./useHoverTransitionGrace";

const VIEWPORT_PADDING = TOOLTIP_VIEWPORT_PADDING;
/**
 * The width `getHorizontalBounds` leaves a tooltip, as a custom property the
 * tooltip's class folds into its own `max-width` (`.viewport-tooltip` in
 * app.css). A class that sets its own `max-width` must read it too.
 */
export const TOOLTIP_BOUNDS_WIDTH_PROPERTY = "--viewport-tooltip-bounds-width";
/**
 * The vertical room between `portalViewportTop()` and the viewport's bottom
 * padding, as a custom property a tall hover card's inner scroll container can
 * cap its `max-height` to without clipping an outer `.tooltip-hover-bridge`.
 */
export const TOOLTIP_BOUNDS_HEIGHT_PROPERTY = "--viewport-tooltip-bounds-height";
/** Where a pointer-anchored tooltip sits relative to the cursor's hotspot:
 *  right of the arrow and below its tail, as a native cursor tooltip does. */
const POINTER_OFFSET_X = 12;
const POINTER_OFFSET_Y = 20;
/**
 * Short entry delay for dense metadata tooltips. It filters incidental pointer
 * crossings without requiring the pointer to remain perfectly stationary.
 */
export const TOOLTIP_HOVER_DELAY_MS = 250;

/**
 * The strips that reserve room for the macOS traffic lights — their
 * `padding-left: 80px` IS the buttons' room. Which one is on screen depends on
 * the layout: the sidebar's masthead normally, the thread header's relocated
 * cluster when the sidebar is hidden (`.sidebar` goes `display: none` and the
 * cluster takes over the reservation), the nav masthead in Settings.
 *
 * Deliberately not every drag region. `.thread-header` and
 * `.settings-titlebar` drag too, but they sit to the RIGHT of the stoplights
 * and are content strips — flooring tooltips below them would push half the
 * sidebar's tooltips down the window to protect nothing.
 *
 * `.app-titlebar` is absent for a different reason: the Windows strip sits
 * ABOVE `.app-shell` (which carries `margin-top: var(--win-titlebar-h)`), so
 * the shell-boundary clamp below already clears it.
 */
const STOPLIGHT_GUTTER_SELECTORS = [
  ".sidebar__masthead",
  ".thread-header__masthead",
  ".settings-nav__masthead",
];

/**
 * The highest y a portalled surface may occupy: below the Windows title bar
 * and clear of the macOS traffic lights.
 *
 * Exported because every portal on `document.body` has this problem, not just
 * tooltips — the surface picker's popover flips upward and would otherwise
 * render under the same chrome. Nothing here reads tooltip state.
 */
export function portalViewportTop(): number {
  // On Windows the fixed custom title bar occupies the top of the renderer,
  // while `.app-shell` begins immediately below it. Portal tooltips live on
  // document.body, so the raw viewport top would let them render underneath
  // that higher title-bar layer. The shell boundary is also zero on platforms
  // without the custom strip, preserving the ordinary viewport behavior.
  const appShell = document.querySelector<HTMLElement>(".app-shell");
  const appShellTop = appShell?.getBoundingClientRect().top ?? 0;
  const viewportTop = Math.max(
    VIEWPORT_PADDING,
    appShellTop + VIEWPORT_PADDING,
  );
  // macOS reserves its traffic lights INSIDE the renderer (`titleBarStyle:
  // "hiddenInset"`), so `.app-shell` starts at 0 and the clamp above happily
  // parks a tooltip on top of the close/minimize/zoom buttons and the wordmark
  // beside them. Nothing about that region is hoverable content — it is native
  // window chrome that a tooltip must never cover.
  //
  // Only there, though. No other platform puts window buttons inside the
  // renderer, and macOS fullscreen hides them — which is why app.css drops the
  // 80px reservation under `[data-fullscreen="true"]`. Flooring anyway would
  // push tooltips below a gutter that is not on screen, flipping ones that had
  // room above onto the content they point at.
  const root = document.documentElement;
  if (
    root.dataset.platform !== "darwin"
    || root.dataset.fullscreen === "true"
  ) {
    return viewportTop;
  }
  let gutterFloor = viewportTop;
  for (const selector of STOPLIGHT_GUTTER_SELECTORS) {
    const gutter = document.querySelector<HTMLElement>(selector);
    if (!gutter) {
      continue;
    }
    const rect = gutter.getBoundingClientRect();
    // Only a strip actually anchored to the top of the window is a floor. One
    // scrolled or laid out further down is ordinary content, and a hidden one
    // (the sidebar collapsed) measures zero and reserves nothing.
    if (rect.height > 0 && rect.top <= appShellTop + VIEWPORT_PADDING) {
      gutterFloor = Math.max(gutterFloor, rect.bottom);
    }
  }
  return gutterFloor;
}

/**
 * The plain tooltip showing in this window, if any.
 *
 * Every instance of the hook owns its own state, so two surfaces could each
 * show one: a rail tab still hovered after a click kept its data-tooltip while
 * keyboard focus raised a linked directory's rail tooltip beside it. Showing
 * any plain tooltip hides this one first, so the window never shows two.
 * Enterable cards (`interactive`) stay out of it: `hover-card-bridge.ts` owns
 * their lifecycle, and a card's pointer bridge must not be cut short by an
 * unrelated tooltip.
 */
let activePlainTooltip: { current: () => void } | null = null;
let latestPlainTooltipRequest = 0;

/** Record the triggering event when a plain tooltip must mount before it can show. */
export function reservePlainTooltipRequest(): number {
  latestPlainTooltipRequest += 1;
  return latestPlainTooltipRequest;
}

export type TooltipPoint = { x: number; y: number };

/**
 * Where the pointer last was, and what it was over, from the document's own
 * mouse events. A trigger shows its card from `mouseenter`, before the hook
 * listens to anything, so the hook cannot learn this from its own listeners;
 * one set of passive capture listeners per document serves every enterable
 * card, installed when the first one mounts. Cleared when the pointer leaves
 * the window.
 */
let lastPointer: { point: TooltipPoint; over: EventTarget | null } | null = null;
let pointerTrackingInstalled = false;

function installPointerTracking(): void {
  if (pointerTrackingInstalled || typeof document === "undefined") return;
  pointerTrackingInstalled = true;
  const record = (event: MouseEvent): void => {
    lastPointer = { point: { x: event.clientX, y: event.clientY }, over: event.target };
  };
  const options = { capture: true, passive: true };
  document.addEventListener("mousemove", record, options);
  document.addEventListener("mouseover", record, options);
  document.addEventListener("mouseout", (event) => {
    if (event.relatedTarget === null) lastPointer = null;
  }, options);
}

/**
 * Read the target's current rectangle if the pointer was last over the
 * target and the rectangle still contains that point. A target can move
 * out from under a stationary pointer before the browser sends a hover event.
 */
function readPointerRestingRect(target: HTMLElement): DOMRect | undefined {
  if (!lastPointer || !(lastPointer.over instanceof Node) || !target.contains(lastPointer.over)) {
    return undefined;
  }
  const { x, y } = lastPointer.point;
  const rect = target.getBoundingClientRect();
  const containsPointer = rect.width > 0 && rect.height > 0
    && x >= rect.left && x < rect.left + rect.width
    && y >= rect.top && y < rect.top + rect.height;
  return containsPointer ? rect : undefined;
}

/** An `overflow` value that clips descendants. jsdom reports "" for unset. */
function overflowClips(value: string): boolean {
  return value !== "" && value !== "visible";
}

/** Collect every ancestor of `target` whose overflow clips descendants. */
function collectClippingAncestors(target: HTMLElement): HTMLElement[] {
  const clipping: HTMLElement[] = [];
  for (let element = target.parentElement; element && element !== document.body; element = element.parentElement) {
    const style = window.getComputedStyle(element);
    if (overflowClips(style.overflowX) || overflowClips(style.overflowY)) {
      clipping.push(element);
    }
  }
  return clipping;
}

/**
 * Whether any of `rect` is still on screen: inside the viewport and inside
 * every ancestor of `target` that clips it. A chip scrolled out of its lane
 * is still laid out, but a card following it would float beside nothing.
 *
 * When `clippingAncestors` is supplied (cached for an observed visible anchor
 * and invalidated on ancestor mutations), this skips walking all ancestors and
 * calling `getComputedStyle` on every scroll event (`O(clipping)` instead of
 * `O(depth)`).
 */
function anchorOnScreen(
  target: HTMLElement,
  rect: DOMRect,
  clippingAncestors?: readonly HTMLElement[],
): boolean {
  const outside = (clip: { top: number; bottom: number; left: number; right: number }): boolean =>
    rect.bottom <= clip.top || rect.top >= clip.bottom
    || rect.right <= clip.left || rect.left >= clip.right;
  if (outside({ top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth })) {
    return false;
  }
  if (clippingAncestors) {
    for (const element of clippingAncestors) {
      if (outside(element.getBoundingClientRect())) return false;
    }
    return true;
  }
  for (let element = target.parentElement; element && element !== document.body; element = element.parentElement) {
    const style = window.getComputedStyle(element);
    if (!overflowClips(style.overflowX) && !overflowClips(style.overflowY)) continue;
    if (outside(element.getBoundingClientRect())) return false;
  }
  return true;
}

/**
 * For an enterable surface that places itself (the sidebar's `+N PRs` list):
 * where its trigger sits now, when the operator is still reading from it
 * (focus on it, or the pointer resting on it, as `loseAnchor` decides for
 * the cards this hook draws) and it is still on screen. Undefined when the
 * surface has nothing to follow. Call `trackPointerForEnterableSurfaces`
 * once it mounts, so the pointer is known before it is needed.
 */
export function readHeldTriggerRect(target: HTMLElement): DOMRect | undefined {
  const rect = target.contains(document.activeElement)
    ? target.getBoundingClientRect()
    : readPointerRestingRect(target);
  return rect && anchorOnScreen(target, rect) ? rect : undefined;
}

/** Starts the document-level pointer record `readHeldTriggerRect` reads. */
export const trackPointerForEnterableSurfaces = installPointerTracking;

type TooltipState = {
  content: ReactNode;
  horizontalBounds?: {
    left: number;
    right: number;
  };
  boundsHeight?: number;
  targetTop: number;
  targetBottom: number;
  targetLeft: number;
  /** `left + width`, not `right`: a rect stubbed with only a size has no
   *  `right`, and a NaN position re-renders forever. */
  targetRight: number;
  /** Set for a tooltip that follows the pointer rather than its anchor's box.
   *  The live position is in `pointerRef`; moves never pass through state. */
  followsPointer?: boolean;
  /** Computed left after measure; undefined on the first paint. */
  left?: number;
  /** Computed top after measure; undefined on the first paint. */
  top?: number;
  /**
   * An element inside a beside card that keeps its place on screen while
   * the content around it changes, measured against this anchor position.
   */
  keep?: TooltipKeep & { targetTop: number };
};

/** An element inside the card and the viewport `top` it should keep. */
export type TooltipKeep = { element: HTMLElement; top: number };

type TooltipTargetRect = {
  bottom: number;
  left: number;
  right: number;
  top: number;
};

/** What a mutation revealed about the anchor a visible tooltip points at. */
type AnchorState =
  | { status: "gone" }
  | { status: "unchanged" }
  | { status: "relocated" }
  | { status: "settling"; rect: TooltipTargetRect };

type DelayedTooltipContent = ReactNode | (() => ReactNode);

/**
 * Keyframe keys that describe the keyframe rather than an animated property.
 */
const KEYFRAME_METADATA_KEYS = new Set([
  "composite",
  "computedOffset",
  "easing",
  "offset",
]);

/**
 * Properties whose animation repaints a box without moving it. Anything absent
 * from this list counts as motion — the safe direction, since a missed motion
 * is the flake this guard exists to prevent, while a false one only delays a
 * dismissal.
 */
const PAINT_ONLY_ANIMATED_PROPERTIES = new Set([
  "backdropFilter",
  "background",
  "backgroundColor",
  "backgroundImage",
  "backgroundPosition",
  "borderBottomColor",
  "borderColor",
  "borderLeftColor",
  "borderRightColor",
  "borderTopColor",
  "boxShadow",
  "color",
  "fill",
  "filter",
  "opacity",
  "outlineColor",
  "stroke",
  "textShadow",
  "visibility",
]);

/**
 * The parts of `KeyframeEffect` this needs, read structurally: `AnimationEffect`
 * declares none of them, and a test double implements only these.
 */
type AnimatedEffect = {
  // `CSSNumberish` in lib.dom, so it is read defensively below.
  getComputedTiming?: () => { activeDuration?: unknown };
  getKeyframes?: () => Record<string, unknown>[];
  pseudoElement?: string | null;
};

function effectMovesAnchor(effect: AnimatedEffect): boolean {
  // A pseudo-element is painted by its host and lays out nothing beneath it, so
  // the `::before`/`::after` fades and slides all over app.css never move an
  // anchor — and counting them would suspend the dismissal rule during an
  // ordinary hover.
  if (effect.pseudoElement) {
    return false;
  }
  // An endlessly animating ancestor never settles, so there is no resting
  // rectangle to re-baseline to and waiting on it would disable dismissal for
  // the tooltip's whole life. Leave those to the ordinary movement rules.
  const activeDuration = effect.getComputedTiming?.().activeDuration;
  if (typeof activeDuration === "number" && !Number.isFinite(activeDuration)) {
    return false;
  }
  if (typeof effect.getKeyframes !== "function") {
    return true;
  }
  let animatedAProperty = false;
  for (const keyframe of effect.getKeyframes()) {
    for (const property of Object.keys(keyframe)) {
      if (KEYFRAME_METADATA_KEYS.has(property)) {
        continue;
      }
      animatedAProperty = true;
      if (!PAINT_ONLY_ANIMATED_PROPERTIES.has(property)) {
        return true;
      }
    }
  }
  return !animatedAProperty;
}

/**
 * The running animations and transitions that are moving `target` — its own,
 * or any ancestor's, since a transformed ancestor drags every rectangle
 * beneath it.
 *
 * An animated anchor is in motion, not relocated, and the two have to be told
 * apart: `getBoundingClientRect` reports the transformed position, so an
 * anchor halfway through a slide-in measures somewhere it is about to leave.
 *
 * Walks the ancestors instead of filtering `document.getAnimations()`. This
 * runs on every hover of every tooltip anchor in the app, and the document-wide
 * list grows with every scanner, spinner and blinking dot on screen, none of
 * which can contain the anchor.
 *
 * jsdom implements no Web Animations API, so this reports nothing there and
 * the movement rules below behave exactly as they did before.
 */
function animationsMovingAnchor(target: HTMLElement): Animation[] {
  const moving: Animation[] = [];
  for (
    let element: Element | null = target;
    element;
    element = element.parentElement
  ) {
    if (typeof element.getAnimations !== "function") {
      break;
    }
    for (const animation of element.getAnimations()) {
      if (animation.playState !== "running") {
        continue;
      }
      const effect: AnimatedEffect | null = animation.effect;
      if (effect && effectMovesAnchor(effect)) {
        moving.push(animation);
      }
    }
  }
  return moving;
}

function toTargetRect(rect: DOMRect | TooltipTargetRect): TooltipTargetRect {
  const left = Number.isFinite(rect.left) ? rect.left : 0;
  const top = Number.isFinite(rect.top) ? rect.top : 0;
  // Derive `right`/`bottom` from `left + width` / `top + height` when present:
  // test doubles stubbed with only a size omit `right`/`bottom`, and storing
  // `undefined` produces `NaN` placement coordinates that re-render forever.
  const right = "width" in rect && Number.isFinite(rect.width)
    ? left + rect.width
    : Number.isFinite(rect.right) ? rect.right : left;
  const bottom = "height" in rect && Number.isFinite(rect.height)
    ? top + rect.height
    : Number.isFinite(rect.bottom) ? rect.bottom : top;
  return {
    bottom,
    left,
    right,
    top,
  };
}

/**
 * Hook for portal-rendered tooltips that escape any clipping ancestor
 * (sidebar scroll regions, overflow:hidden chips, etc.) and clamp
 * themselves to viewport bounds. A plain-text tooltip needs none of this
 * wiring: `tooltip-target` + `data-tooltip` reaches the same portal through
 * `DataTooltipLayer`. Call the hook directly for `ReactNode` content, a card
 * class, a hover delay, or a pointer-anchored tooltip.
 *
 * Pattern adapted from ThreadContextPanel's railTooltip — same
 * measure-then-clamp two-pass render, same portal target.
 *
 * Usage:
 *   const { show, hide, tooltipNode } =
 *     useViewportTooltip({ className: "messaging-tooltip" });
 *   return (
 *     <span
 *       onMouseEnter={(e) => show(e.currentTarget, "Multi\nline\ntext")}
 *       onMouseLeave={hide}
 *       onFocus={(e) => show(e.currentTarget, "Multi\nline\ntext")}
 *       onBlur={hide}
 *     >
 *       …
 *       {tooltipNode}
 *     </span>
 *   );
 */
/** What `useViewportTooltip` returns, for a component that is handed one
 *  rather than creating its own. */
export type ViewportTooltip = ReturnType<typeof useViewportTooltip>;

/**
 * A surface's single tooltip, offered to everything inside it.
 *
 * Separate instances share only the window's plain-tooltip slot, so a second
 * instance closes the first rather than updating it in place. A surface whose
 * controls are partly its own and
 * partly passed in by a caller (the lightbox pill, which takes extra copy
 * controls as a prop) cannot thread a prop to all of them, so it publishes
 * one here instead.
 */
const ViewportTooltipContext = createContext<ViewportTooltip | undefined>(undefined);

export const ViewportTooltipProvider = ViewportTooltipContext.Provider;

/** The surrounding surface's tooltip, or `undefined` outside one. */
export function useInheritedViewportTooltip(): ViewportTooltip | undefined {
  return useContext(ViewportTooltipContext);
}

/**
 * The hover-and-focus handler quad every caller of this hook writes, as one
 * spreadable object. Focus as well as hover, so the tooltip is reachable from
 * the keyboard; `currentTarget` rather than a captured ref, so one helper
 * serves every control on a surface.
 *
 * Use it in place of the native `title` attribute wherever a control sits
 * inside a clipping or layered surface — and note that `title` is also the
 * only one of the two that a natively `disabled` control can still show, since
 * a disabled control dispatches no pointer or focus events at all. A greyed-out
 * control that needs to explain itself wants `aria-disabled` and a guarded
 * handler, not `disabled`.
 */
export function tooltipHandlers(
  tooltip: Pick<ViewportTooltip, "show" | "hide">,
  content: ReactNode,
): {
  onMouseEnter: (event: ReactMouseEvent<HTMLElement>) => void;
  onMouseLeave: () => void;
  onFocus: (event: ReactFocusEvent<HTMLElement>) => void;
  onBlur: () => void;
} {
  return {
    onMouseEnter: (event) => tooltip.show(event.currentTarget, content),
    onMouseLeave: tooltip.hide,
    onFocus: (event) => tooltip.show(event.currentTarget, content),
    onBlur: tooltip.hide,
  };
}

export function useViewportTooltip(options: {
  /** CSS class applied to the rendered tooltip element. */
  className: string;
  /** Release an owner that mounts this controller only for an active anchor. */
  onDismiss?: (target: HTMLElement) => void;
  /**
   * `beside`: beside the anchor, level with the target: right, left, below,
   * above. `below`: under the target, lined up with its left edge, for a
   * card opening under one of a row of tabs.
   */
  placement?: "above-below" | "beside" | "below";
  /**
   * Rectangle to keep clear in beside placement (for example, a row's list).
   * Defaults to the target. Re-read after content updates and anchor settling.
   */
  getAnchorRect?: (target: HTMLElement) => TooltipTargetRect;
  /**
   * Optional horizontal boundaries for a tooltip that must remain within a
   * local surface as well as escaping that surface's clipping ancestor.
   */
  getHorizontalBounds?: (
    target: HTMLElement,
  ) => { left: number; right: number } | undefined;
  /**
   * A card the pointer can enter, with pointer shortcuts in it: it takes
   * pointer events, a press inside it does not dismiss it, and it reports
   * the pointer entering and leaving it. Its controls stay out of the Tab
   * order; the trigger keeps the keyboard's way to each action.
   */
  interactive?: {
    /** An interactive popup which can take keyboard focus. */
    dialogLabel?: string;
    onPointerEnter: () => void;
    onPointerLeave: () => void;
    /**
     * Fill the gap between the trigger and the card with a transparent part
     * of the card (`tooltipBridgeRect`), so the pointer crosses straight
     * from one to the other. When a placement anchor is supplied, fill only
     * the gap outside that anchor. For a card that opens next to its trigger over
     * other hover targets; the grace period alone loses to any of them that
     * claims the pointer on the way.
     */
    bridge?: boolean;
    /**
     * A card this one opened beside itself, such as a row's PR card: its own
     * portal, outside this card's element. A press in it is a press in this card.
     */
    getNestedSurface?: () => HTMLElement | null;
    /** Claim Escape from the visible card or its anchor. */
    claimEscape?: boolean;
  };
}): {
  /**
   * DOM id stamped on the rendered tooltip. Point the trigger at it with
   * `aria-describedby={visible ? tooltipId : undefined}` when the tooltip
   * carries content a screen reader needs — a structured card is otherwise
   * sighted-only, since the portal sits outside the trigger's subtree and
   * nothing else references it. Gate on `visible`: an `aria-describedby`
   * naming an absent element is a dangling reference.
   */
  tooltipId: string;
  /** A deferred plain tooltip passes the request it reserved at the trigger. */
  show: (target: HTMLElement, content: ReactNode, reservedRequest?: number) => void;
  /**
   * Show beside the pointer instead of above or below `target`, for a target
   * too large for its edge to say what the tooltip is about. `target` is
   * still the anchor the dismissal rules watch. Call `movePointer` from the
   * target's pointer moves to follow it.
   */
  showAtPointer: (
    target: HTMLElement,
    point: TooltipPoint,
    content: ReactNode,
  ) => void;
  /** Move a pointer-anchored tooltip. False, and nothing moves, when the
   *  tooltip showing (if any) is not one. */
  movePointer: (point: TooltipPoint) => boolean;
  /**
   * Arm a tooltip after a short delay from pointer entry. Pointer movement does
   * not restart the delay; leaving the target should call `hide` to cancel it.
   * `delayMs` lengthens the wait for a large target the pointer crosses on
   * its way elsewhere; it defaults to `TOOLTIP_HOVER_DELAY_MS`.
   */
  showAfterDelay: (
    target: HTMLElement,
    content: DelayedTooltipContent,
    delayMs?: number,
  ) => void;
  /**
   * Replace the content of an already-visible tooltip in place (no-op
   * while hidden). Keeps the current position until the re-measure pass
   * settles, so live data updates don't blink the tooltip.
   *
   * With `keep`, the card is placed so that element stays where it was on
   * screen: a button the pointer is on stays under the pointer as the card
   * grows or shrinks around it. A card above or below its target keeps its
   * left edge and may cover the target rather than jump away. The card
   * keeps that hold until it hides or its anchor moves.
   */
  update: (content: ReactNode, options?: { keep?: TooltipKeep }) => void;
  hide: () => void;
  /** Cancel any pending `showAfterDelay` without closing a currently visible tooltip. */
  cancelPendingDelay: () => void;
  /** The shown tooltip's element, if any. */
  getElement: () => HTMLElement | null;
  /** Whether the tooltip is currently shown. */
  visible: boolean;
  tooltipNode: ReactNode;
} {
  const { className, getHorizontalBounds, placement, getAnchorRect, interactive, onDismiss } = options;
  const interactiveRef = useRef(interactive);
  interactiveRef.current = interactive;
  const tooltipRef = useRef<HTMLDivElement>(null);
  const bridgeRef = useRef<HTMLDivElement>(null);
  const targetRef = useRef<HTMLElement | null>(null);
  const pendingTargetRef = useRef<HTMLElement | null>(null);
  const targetRectRef = useRef<TooltipTargetRect | null>(null);
  /** Cached clipping ancestors for the currently observed visible anchor. */
  const clippingAncestorsRef = useRef<HTMLElement[] | null>(null);
  const anchorObserverRef = useRef<TooltipAnchorObserver | null>(null);
  const hoverDelayTimerRef = useRef<number | null>(null);
  const pendingDelayCleanupRef = useRef<(() => void) | null>(null);
  /** True while the anchor is animating and its settled baseline is pending. */
  const anchorSettlingRef = useRef(false);
  const anchorGenerationRef = useRef(0);
  /** The pointer is inside an enterable card. */
  const pointerInCardRef = useRef(false);
  /**
   * Runs for the hover grace after the pointer leaves an enterable card. The
   * card still holds the operator until it ends: a pointer that slips out and
   * back is still using it, even if the layout moved meanwhile.
   */
  const cardLeaveGraceRef = useRef<number | null>(null);
  /**
   * The anchor moved, scrolled or left while an enterable card held the
   * operator. The card stayed; letting go of it closes it.
   */
  const anchorLostWhileHeldRef = useRef(false);
  // Read from the settle callback below, which re-measures the bounds after the
  // motion stops. A ref rather than a dependency: consumers pass an inline
  // arrow, and threading that identity through `rememberTarget` would rebuild
  // `show` every render and defeat the memoized panels it is passed to.
  const getHorizontalBoundsRef = useRef(getHorizontalBounds);
  const getAnchorRectRef = useRef(getAnchorRect);
  const tooltipId = useId();
  const [state, setState] = useState<TooltipState | undefined>(undefined);
  const stateRef = useRef<TooltipState | undefined>(undefined);
  stateRef.current = state;
  const pointerRef = useRef<TooltipPoint | null>(null);
  /** The showing tooltip's bounds, for the per-frame writes that skip state. */
  const pointerBoundsRef = useRef<TooltipState["horizontalBounds"]>(undefined);
  const pointerFrameRef = useRef<number | null>(null);
  /** Cached layout metrics for scroll-following DOM updates without re-renders. */
  const tooltipSizeRef = useRef<{
    width: number;
    height: number;
    clientLeft: number;
    clientTop: number;
  } | null>(null);
  const positionRef = useRef<{ left: number; top: number } | null>(null);
  const viewportTopRef = useRef<number>(VIEWPORT_PADDING);

  // A boolean dependency: callers pass `interactive` as an inline object.
  const enterable = interactive !== undefined;
  useEffect(() => {
    if (enterable) installPointerTracking();
  }, [enterable]);

  useEffect(() => {
    getHorizontalBoundsRef.current = getHorizontalBounds;
  }, [getHorizontalBounds]);

  useLayoutEffect(() => {
    getAnchorRectRef.current = getAnchorRect;
  }, [getAnchorRect]);

  const clearPendingDelayListeners = useCallback((): void => {
    pendingDelayCleanupRef.current?.();
    pendingDelayCleanupRef.current = null;
  }, []);

  const clearHoverDelay = useCallback((): void => {
    if (hoverDelayTimerRef.current !== null) {
      window.clearTimeout(hoverDelayTimerRef.current);
      hoverDelayTimerRef.current = null;
    }
    pendingTargetRef.current = null;
    clearPendingDelayListeners();
  }, [clearPendingDelayListeners]);

  // This instance's identity in `activePlainTooltip`: the ref object is stable
  // for the hook's life, and its `current` is always the latest `hide`.
  const hideRef = useRef<() => void>(() => {});
  const closeVisibleRef = useRef<() => void>(() => {});

  /**
   * Close the currently visible tooltip without cancelling a pending
   * `showAfterDelay` that was armed for a *different* trigger (for example,
   * when an old card's leave grace expires after a scroll while a new row's
   * swap delay is already waiting).
   */
  const closeVisible = useCallback((): void => {
    recordRendererUpdate(RendererUpdateEvent.tooltipHide, tooltipId);
    const target = targetRef.current;
    if (activePlainTooltip === hideRef) {
      activePlainTooltip = null;
    }
    anchorGenerationRef.current += 1;
    targetRef.current = null;
    targetRectRef.current = null;
    clippingAncestorsRef.current = null;
    tooltipSizeRef.current = null;
    positionRef.current = null;
    anchorSettlingRef.current = false;
    pointerInCardRef.current = false;
    if (cardLeaveGraceRef.current !== null) {
      window.clearTimeout(cardLeaveGraceRef.current);
      cardLeaveGraceRef.current = null;
    }
    anchorLostWhileHeldRef.current = false;
    pointerRef.current = null;
    if (pointerFrameRef.current !== null) {
      window.cancelAnimationFrame(pointerFrameRef.current);
      pointerFrameRef.current = null;
    }
    setState(undefined);
    if (target) onDismiss?.(target);
  }, [onDismiss, tooltipId]);
  closeVisibleRef.current = closeVisible;

  const hide = useCallback((): void => {
    const pendingTarget = targetRef.current === null ? pendingTargetRef.current : null;
    clearHoverDelay();
    closeVisible();
    if (pendingTarget) onDismiss?.(pendingTarget);
  }, [clearHoverDelay, closeVisible, onDismiss]);
  hideRef.current = hide;

  /**
   * Whether an enterable card holds the operator: the pointer is in it, left
   * it less than the hover grace ago, or focus is on one of its controls or
   * in a surface it opened beside itself (`getNestedSurface`, such as its
   * menu). A
   * held card is no longer about its anchor, so layout under it (a row above
   * gaining a chip, scroll anchoring compensating for it) must not close it
   * while the operator is mid-action.
   */
  const cardHoldsOperator = useCallback((): boolean => {
    if (!interactiveRef.current) return false;
    const card = tooltipRef.current;
    return pointerInCardRef.current
      || cardLeaveGraceRef.current !== null
      || (card !== null && card.contains(document.activeElement))
      || interactiveRef.current.getNestedSurface?.()?.contains(document.activeElement) === true;
  }, []);

  /** Take the window's one plain-tooltip slot, hiding whoever held it. */
  const claimPlainTooltipSlot = useCallback((reservedRequest: number | undefined): void => {
    if (interactiveRef.current) {
      return;
    }
    if (reservedRequest === undefined) reservePlainTooltipRequest();
    const previous = activePlainTooltip;
    activePlainTooltip = hideRef;
    if (previous && previous !== hideRef) {
      previous.current();
    }
  }, []);

  /**
   * Wait out the motion, then re-baseline the anchor and re-anchor the tooltip
   * to where it actually came to rest.
   *
   * A rectangle measured mid-animation is a position the anchor is leaving, and
   * it would stay the baseline for the rest of the tooltip's life: the context
   * rail's panel plays a 220ms `translateX(12px) -> 0` on mount, so a tooltip
   * opened during it recorded coordinates the anchor never returns to, and the
   * next mutation anywhere in the document read that as a move and tore the
   * portal down.
   */
  const scheduleAnchorSettle = useCallback(
    function schedule(target: HTMLElement, generation = anchorGenerationRef.current): void {
      const animations = animationsMovingAnchor(target);
      anchorSettlingRef.current = animations.length > 0;
      if (!anchorSettlingRef.current) {
        return;
      }
      void Promise.allSettled(
        animations.map((animation) => animation.finished),
      ).then(() => {
        if (anchorGenerationRef.current !== generation
          || targetRef.current !== target || !target.isConnected) {
          return;
        }
        // Motion that started while this was waiting leaves the anchor just as
        // unsettled: re-arm on the new set rather than re-anchoring the tooltip
        // to another rectangle it is about to leave.
        if (animationsMovingAnchor(target).length > 0) {
          schedule(target, generation);
          return;
        }
        anchorSettlingRef.current = false;
        const settled = target.getBoundingClientRect();
        const nextTargetRect = toTargetRect(settled);
        targetRectRef.current = nextTargetRect;
        anchorObserverRef.current?.updateBaseline(nextTargetRect);
        setState((current) =>
          current
            ? {
                ...current,
                // Measured from the same moving layout as the rectangle, so it
                // is stale for exactly as long.
                horizontalBounds: getHorizontalBoundsRef.current?.(target),
                targetTop: settled.top,
                targetBottom: settled.bottom,
                targetLeft: settled.left,
                targetRight: settled.left + settled.width,
              }
            : current,
        );
      });
    },
    [],
  );

  /**
   * Re-anchor to where the trigger sits now. Updates the observer baseline in
   * place and writes the repositioned portal straight to the DOM when the card
   * is already measured, avoiding per-scroll React commits and observer
   * teardowns.
   */
  const followAnchor = useCallback((target: HTMLElement, rect: DOMRect): void => {
    // A scroll that left the trigger in place needs no new placement.
    const remembered = targetRectRef.current;
    if (remembered && anchorRectsMatch(rect, remembered)) return;
    const nextTargetRect = toTargetRect(rect);
    targetRectRef.current = nextTargetRect;
    anchorObserverRef.current?.updateBaseline(nextTargetRect);
    const horizontalBounds = getHorizontalBoundsRef.current?.(target);
    pointerBoundsRef.current = horizontalBounds;
    const current = stateRef.current;
    const tooltipElement = tooltipRef.current;
    const size = tooltipSizeRef.current;
    if (
      current
      && !current.followsPointer
      && tooltipElement
      && size
      && positionRef.current
      && horizontalBoundsMatch(current.horizontalBounds, horizontalBounds)
    ) {
      const horizontalRange = tooltipHorizontalRange(horizontalBounds, window.innerWidth);
      const bounds = {
        ...horizontalRange,
        top: viewportTopRef.current,
        bottom: window.innerHeight - VIEWPORT_PADDING,
      };
      const separateAnchor = placement === "beside"
        ? getAnchorRectRef.current?.(target)
        : undefined;
      const position = placement === "beside"
        ? besideTooltipPosition({
            anchor: separateAnchor ?? nextTargetRect,
            targetTop: nextTargetRect.top,
            width: size.width,
            height: size.height,
            bounds,
          })
        : placement === "below"
          ? belowTooltipPosition({ target: nextTargetRect, width: size.width, height: size.height, bounds })
          : anchoredTooltipPosition({ target: nextTargetRect, width: size.width, height: size.height, bounds });
      // Check running animations before mutating inline styles: `getAnimations()`
      // flushes dirty layout if called after writing `style.left`/`style.top`.
      scheduleAnchorSettle(target);
      positionRef.current = position;
      tooltipElement.style.left = `${position.left}px`;
      tooltipElement.style.top = `${position.top}px`;
      const bridge = bridgeRef.current;
      if (bridge) {
        const cardRect = {
          top: position.top,
          bottom: position.top + size.height,
          left: position.left,
          right: position.left + size.width,
        };
        const gap = tooltipBridgeRect(separateAnchor ?? nextTargetRect, cardRect);
        if (!gap) {
          bridge.style.display = "none";
        } else {
          bridge.style.display = "block";
          bridge.style.left = `${gap.left - size.clientLeft}px`;
          bridge.style.top = `${gap.top - size.clientTop}px`;
          bridge.style.width = `${gap.width}px`;
          bridge.style.height = `${gap.height}px`;
        }
      }
      return;
    }
    setState((prev) =>
      prev
        ? {
            ...prev,
            horizontalBounds,
            targetTop: rect.top,
            targetBottom: rect.bottom,
            targetLeft: rect.left,
            targetRight: rect.left + rect.width,
          }
        : prev,
    );
    scheduleAnchorSettle(target);
  }, [placement, scheduleAnchorSettle]);

  /**
   * The anchor moved or went away: close, unless the card holds the operator
   * (it stays put) or its trigger does (it follows the trigger).
   */
  const loseAnchor = useCallback((): void => {
    if (cardHoldsOperator()) {
      anchorLostWhileHeldRef.current = true;
      return;
    }
    const target = targetRef.current;
    if (interactiveRef.current && target?.isConnected) {
      // A focused or hovered trigger keeps its card while the trigger is
      // still visible. Use the same live box for that check and re-anchoring.
      const rect = target.contains(document.activeElement)
        ? target.getBoundingClientRect()
        : readPointerRestingRect(target);
      if (rect) {
        let clippingAncestors = clippingAncestorsRef.current;
        if (!clippingAncestors) {
          clippingAncestors = collectClippingAncestors(target);
          if (anchorObserverRef.current) {
            clippingAncestorsRef.current = clippingAncestors;
          }
        }
        if (anchorOnScreen(target, rect, clippingAncestors)) {
          followAnchor(target, rect);
          return;
        }
      }
    }
    closeVisible();
  }, [cardHoldsOperator, closeVisible, followAnchor]);

  const rememberTarget = useCallback((target: HTMLElement): DOMRect | undefined => {
    if (!target.isConnected) {
      targetRef.current = null;
      targetRectRef.current = null;
      clippingAncestorsRef.current = null;
      anchorSettlingRef.current = false;
      return undefined;
    }
    anchorGenerationRef.current += 1;
    const rect = target.getBoundingClientRect();
    const nextTargetRect = toTargetRect(rect);
    const sameTarget = targetRef.current === target;
    targetRef.current = target;
    targetRectRef.current = nextTargetRect;
    clippingAncestorsRef.current = null;
    if (sameTarget) {
      anchorObserverRef.current?.updateBaseline(nextTargetRect);
    }
    scheduleAnchorSettle(target);
    return rect;
  }, [scheduleAnchorSettle]);

  // Measure the rendered tooltip and clamp position so it stays in the
  // viewport and on the side of the target where it fits. The first
  // paint renders with left/top undefined (visibility hidden); content
  // updates re-measure from the already-visible position and only
  // reposition when the size actually changed, so the pass settles
  // without flicker.
  useLayoutEffect(() => {
    if (!state) {
      return;
    }
    const tooltipElement = tooltipRef.current;
    if (!tooltipElement) {
      return;
    }
    const rect = tooltipElement.getBoundingClientRect();
    tooltipSizeRef.current = {
      width: rect.width,
      height: rect.height,
      clientLeft: tooltipElement.clientLeft,
      clientTop: tooltipElement.clientTop,
    };
    const bridge = bridgeRef.current;
    const target = targetRectRef.current ?? {
      top: state.targetTop,
      bottom: state.targetBottom,
      left: state.targetLeft,
      right: state.targetRight,
    };
    const besideTarget = placement === "beside" ? targetRef.current : null;
    const separateAnchor = besideTarget && (!state.followsPointer || bridge)
      ? getAnchorRectRef.current?.(besideTarget)
      : undefined;
    let position: { left: number; top: number };
    if (state.followsPointer) {
      const point = pointerRef.current;
      if (!point) {
        return;
      }
      position = pointerTooltipPosition(rect, point, state.horizontalBounds);
    } else {
      const horizontalRange = tooltipHorizontalRange(state.horizontalBounds, window.innerWidth);
      const viewportTop = portalViewportTop();
      viewportTopRef.current = viewportTop;
      const bounds = {
        ...horizontalRange,
        top: viewportTop,
        bottom: window.innerHeight - VIEWPORT_PADDING,
      };
      const boundsHeight = Math.max(0, bounds.bottom - bounds.top);
      if (state.boundsHeight !== boundsHeight) {
        setState({ ...state, boundsHeight });
        return;
      }
      const keep = state.keep;
      // The card's top that puts the kept element back where it was; the
      // viewport clamp still wins.
      const keptTop = keep && keep.targetTop === target.top && tooltipElement.contains(keep.element)
        ? keep.top - (keep.element.getBoundingClientRect().top - rect.top)
        : undefined;
      const placedLeft = positionRef.current?.left ?? state.left;
      if (besideTarget) {
        position = besideTooltipPosition({
          anchor: separateAnchor ?? besideTarget.getBoundingClientRect(),
          targetTop: keptTop ?? target.top,
          width: rect.width,
          height: rect.height,
          bounds,
        });
      } else if (keptTop !== undefined && placedLeft !== undefined) {
        // A card above or below its target stays in its column and slides
        // around the kept element. Placing it afresh could flip it to the
        // other side or beside the target, out from under the pointer, and
        // the pointer leaving the card closes it.
        position = {
          left: Math.max(bounds.left, Math.min(placedLeft, bounds.right - rect.width)),
          top: Math.max(bounds.top, Math.min(keptTop, bounds.bottom - rect.height)),
        };
      } else if (placement === "below") {
        position = belowTooltipPosition({ target, width: rect.width, height: rect.height, bounds });
      } else {
        position = anchoredTooltipPosition({ target, width: rect.width, height: rect.height, bounds });
      }
    }
    const currentLeft = positionRef.current?.left ?? state.left;
    const currentTop = positionRef.current?.top ?? state.top;
    if (state.left === undefined || currentLeft !== position.left || currentTop !== position.top) {
      recordRendererUpdate(RendererUpdateEvent.tooltipReposition, tooltipId);
      positionRef.current = position;
      setState({ ...state, ...position });
      // The bridge needs the card's rendered position. The layout effect
      // after this commit measures that box before paint.
      return;
    }
    positionRef.current = position;

    // Placement and the bridge need the same laid-out card and list boxes.
    // Write the bridge directly since it changes nothing else on screen.
    if (!bridge) return;
    const gap = tooltipBridgeRect(separateAnchor ?? target, rect);
    if (!gap) {
      bridge.style.display = "none";
      return;
    }
    // An absolute child is placed from the card's padding box, inside its
    // border; the rectangle is measured from the border box.
    bridge.style.display = "block";
    bridge.style.left = `${gap.left - tooltipElement.clientLeft}px`;
    bridge.style.top = `${gap.top - tooltipElement.clientTop}px`;
    bridge.style.width = `${gap.width}px`;
    bridge.style.height = `${gap.height}px`;
  }, [state, tooltipId, placement]);

  const show = useCallback((target: HTMLElement, content: ReactNode, reservedRequest?: number): void => {
    recordRendererUpdate(RendererUpdateEvent.tooltipShow, tooltipId);
    if (reservedRequest !== undefined && reservedRequest !== latestPlainTooltipRequest) {
      onDismiss?.(target);
      return;
    }
    clearHoverDelay();
    if (isNativeDragInteractionActive()) {
      targetRef.current = null;
      targetRectRef.current = null;
      tooltipSizeRef.current = null;
      positionRef.current = null;
      anchorSettlingRef.current = false;
      setState(undefined);
      onDismiss?.(target);
      return;
    }
    const rect = rememberTarget(target);
    if (!rect) {
      tooltipSizeRef.current = null;
      positionRef.current = null;
      setState(undefined);
      onDismiss?.(target);
      return;
    }
    claimPlainTooltipSlot(reservedRequest);
    // Showing again (focus landing on the chip of a held card) measures the
    // anchor afresh, so the card points at it again, and is not held by a
    // leave grace left over from before.
    anchorLostWhileHeldRef.current = false;
    if (cardLeaveGraceRef.current !== null) {
      window.clearTimeout(cardLeaveGraceRef.current);
      cardLeaveGraceRef.current = null;
    }
    const horizontalBounds = getHorizontalBounds?.(target);
    const viewportTop = portalViewportTop();
    viewportTopRef.current = viewportTop;
    const boundsHeight = Math.max(0, window.innerHeight - VIEWPORT_PADDING - viewportTop);
    tooltipSizeRef.current = null;
    positionRef.current = null;
    pointerRef.current = null;
    pointerBoundsRef.current = horizontalBounds;
    setState({
      content,
      horizontalBounds,
      boundsHeight,
      targetTop: rect.top,
      targetBottom: rect.bottom,
      targetLeft: rect.left,
      targetRight: rect.left + rect.width,
    });
  }, [claimPlainTooltipSlot, clearHoverDelay, getHorizontalBounds, onDismiss, rememberTarget, tooltipId]);

  const showAtPointer = useCallback(
    (target: HTMLElement, point: TooltipPoint, content: ReactNode): void => {
      show(target, content);
      if (!targetRef.current) {
        return;
      }
      pointerRef.current = point;
      setState((current) => (current ? { ...current, followsPointer: true } : current));
    },
    [show],
  );

  // Writes the portal's position straight to the DOM, once per frame: routing
  // every pointer move through state would re-render the tooltip's owner, a
  // whole surface, on each one. A later render keeps the written values, since
  // React only rewrites a style it sees change.
  const movePointer = useCallback((point: TooltipPoint): boolean => {
    if (!pointerRef.current) {
      return false;
    }
    pointerRef.current = point;
    if (pointerFrameRef.current !== null) {
      return true;
    }
    pointerFrameRef.current = window.requestAnimationFrame(() => {
      pointerFrameRef.current = null;
      const tooltipElement = tooltipRef.current;
      const latest = pointerRef.current;
      if (!tooltipElement || !latest || tooltipElement.style.visibility === "hidden") {
        return;
      }
      const { left, top } = pointerTooltipPosition(
        tooltipElement.getBoundingClientRect(),
        latest,
        pointerBoundsRef.current,
      );
      tooltipElement.style.left = `${left}px`;
      tooltipElement.style.top = `${top}px`;
    });
    return true;
  }, []);

  useEffect(() => () => {
    if (activePlainTooltip === hideRef) {
      activePlainTooltip = null;
    }
    if (cardLeaveGraceRef.current !== null) {
      window.clearTimeout(cardLeaveGraceRef.current);
    }
    anchorGenerationRef.current += 1;
    if (pointerFrameRef.current !== null) {
      window.cancelAnimationFrame(pointerFrameRef.current);
    }
  }, []);

  const showAfterDelay = useCallback(
    (
      target: HTMLElement,
      content: DelayedTooltipContent,
      delayMs: number = TOOLTIP_HOVER_DELAY_MS,
    ): void => {
      if (targetRef.current === target || pendingTargetRef.current === target) {
        return;
      }
      // As `show` refuses one: a sidebar drag owns the pointer until it ends.
      if (isNativeDragInteractionActive()) return;
      clearHoverDelay();
      if (!target.isConnected) {
        if (stateRef.current !== undefined) {
          targetRef.current = null;
          targetRectRef.current = null;
          tooltipSizeRef.current = null;
          positionRef.current = null;
          anchorSettlingRef.current = false;
          setState(undefined);
        }
        return;
      }
      pendingTargetRef.current = target;
      const cancelPending = (): void => {
        const hadTarget = pendingTargetRef.current;
        clearHoverDelay();
        if (hadTarget && stateRef.current === undefined) {
          onDismiss?.(hadTarget);
        }
      };
      const onPendingKeyDown = (event: KeyboardEvent): void => {
        if (event.key === "Escape") cancelPending();
      };
      const onPendingPointerOrContextMenu = (event: Event): void => {
        if (
          interactiveRef.current
          && event.target instanceof Node
          && (tooltipRef.current?.contains(event.target)
            || interactiveRef.current.getNestedSurface?.()?.contains(event.target)
            || (interactiveRef.current.dialogLabel && target.contains(event.target)))
        ) {
          return;
        }
        cancelPending();
      };
      const onPendingScroll = (event: Event): void => {
        const scrollTarget = event.target;
        if (
          !(scrollTarget === window
            || scrollTarget === document
            || (scrollTarget instanceof Node && scrollTarget.contains(target)))
        ) {
          return;
        }
        if (interactiveRef.current && target.isConnected) {
          // A scroll that leaves the pointer resting on (or focus inside) the
          // trigger keeps the hover delay alive.
          const rect = target.contains(document.activeElement)
            ? target.getBoundingClientRect()
            : readPointerRestingRect(target);
          if (rect && anchorOnScreen(target, rect)) {
            return;
          }
        }
        cancelPending();
      };
      let cancelledSynchronously = false;
      const unsubscribeNativeDrag = subscribeNativeDragInteraction((dragActive) => {
        if (!dragActive) return;
        cancelledSynchronously = true;
        cancelPending();
      });
      if (cancelledSynchronously || pendingTargetRef.current !== target) {
        unsubscribeNativeDrag();
        return;
      }
      window.addEventListener("blur", cancelPending);
      window.addEventListener("resize", cancelPending);
      window.addEventListener("scroll", onPendingScroll, { capture: true, passive: true });
      document.addEventListener("keydown", onPendingKeyDown);
      document.addEventListener("pointerdown", onPendingPointerOrContextMenu, { capture: true });
      document.addEventListener("contextmenu", onPendingPointerOrContextMenu, { capture: true });
      pendingDelayCleanupRef.current = () => {
        unsubscribeNativeDrag();
        window.removeEventListener("blur", cancelPending);
        window.removeEventListener("resize", cancelPending);
        window.removeEventListener("scroll", onPendingScroll, { capture: true });
        document.removeEventListener("keydown", onPendingKeyDown);
        document.removeEventListener("pointerdown", onPendingPointerOrContextMenu, { capture: true });
        document.removeEventListener("contextmenu", onPendingPointerOrContextMenu, { capture: true });
      };
      hoverDelayTimerRef.current = window.setTimeout(() => {
        hoverDelayTimerRef.current = null;
        pendingTargetRef.current = null;
        clearPendingDelayListeners();
        if (!target.isConnected) {
          onDismiss?.(target);
          return;
        }
        const resolved = typeof content === "function" ? content() : content;
        if (resolved === null || resolved === undefined) {
          onDismiss?.(target);
          return;
        }
        show(target, resolved);
      }, delayMs);
    },
    [clearHoverDelay, clearPendingDelayListeners, onDismiss, show],
  );

  const update = useCallback((content: ReactNode, options?: { keep?: TooltipKeep }): void => {
    recordRendererUpdate(RendererUpdateEvent.tooltipUpdate, tooltipId);
    const keep = options?.keep;
    const liveTargetTop = targetRectRef.current?.top;
    setState((current) => (current
      ? {
          ...current,
          content,
          ...(keep ? { keep: { ...keep, targetTop: liveTargetTop ?? current.targetTop } } : {}),
        }
      : current));
  }, [tooltipId]);

  useEffect(() => clearHoverDelay, [clearHoverDelay]);

  // Removal is checked on the owned ancestor path. Layout movement arrives
  // from native observers or one coalesced frame, never a document-wide
  // mutation microtask. Live sibling streaming cannot force anchor layout.
  // Pending hover delays use lightweight cancellation listeners above without
  // mounting observers or re-rendering the owner.
  const visible = state !== undefined;
  const observedTarget = targetRef.current;
  useEffect(() => {
    if (!visible || !observedTarget || !targetRectRef.current) {
      return;
    }
    const unsubscribeNativeDrag = subscribeNativeDragInteraction((active) => {
      if (active) hide();
    });
    // The subscription reports a drag already under way at once, and that
    // hide clears the anchor this effect is about to observe.
    if (!targetRectRef.current) {
      unsubscribeNativeDrag();
      return;
    }
    const onScroll = (event: Event): void => {
      if (anchorLostWhileHeldRef.current) return;
      const scrollTarget = event.target;
      const target = targetRef.current;
      if (
        scrollTarget === window
        || scrollTarget === document
        || (scrollTarget instanceof Node && target && scrollTarget.contains(target))
      ) {
        loseAnchor();
      }
    };
    // Pure: it reports what the anchor did, and the observer below decides.
    // The re-baseline is a write the call site has to make on purpose, because
    // a check that quietly moves the goalposts is the kind a second caller
    // would get wrong.
    const readAnchorState = (observedRect?: DOMRectReadOnly): AnchorState => {
      const target = targetRef.current;
      const rememberedRect = targetRectRef.current;
      if (!target || !rememberedRect || !target.isConnected) {
        return { status: "gone" };
      }
      const currentRect = observedRect ?? target.getBoundingClientRect();
      // Observer rectangles come from a different native path than the
      // remembered `getBoundingClientRect()` and can differ by roundoff.
      if (anchorRectsMatch(currentRect, rememberedRect)) {
        return { status: "unchanged" };
      }
      // Moved — but an anchor still being animated has not gone anywhere the
      // operator can follow it to. Without this, every mutation that lands
      // during a 220ms panel slide-in closes a tooltip that just opened, which
      // is what made `context-rail-linked-directory-tooltips` flaky on the
      // Linux E2E lane. `anchorSettlingRef` keeps the rule in force until the
      // settled baseline lands, so a mutation delivered in the gap between the
      // animation ending and that callback running does not read the last
      // in-flight rectangle as a relocation.
      if (
        !anchorSettlingRef.current
        && animationsMovingAnchor(target).length === 0
      ) {
        return { status: "relocated" };
      }
      return { status: "settling", rect: toTargetRect(currentRect) };
    };
    const stopObserving = observeTooltipAnchor(
      observedTarget,
      targetRectRef.current,
      () => tooltipRef.current,
      (rect) => {
        // A held card already let its anchor go: measuring again decides nothing.
        if (targetRef.current !== observedTarget || anchorLostWhileHeldRef.current) return;
        const anchor = readAnchorState(rect);
        if (anchor.status === "gone" || anchor.status === "relocated") {
          loseAnchor();
        } else if (anchor.status === "settling") {
          // A newly started animation also needs an owned completion callback.
          if (!anchorSettlingRef.current) scheduleAnchorSettle(observedTarget);
          targetRectRef.current = anchor.rect;
        }
      },
      () => {
        clippingAncestorsRef.current = null;
      },
    );
    anchorObserverRef.current = stopObserving;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      const surface = tooltipRef.current;
      const target = event.target;
      if (interactiveRef.current?.claimEscape && surface && target instanceof Node
        && (surface.contains(target) || targetRef.current?.contains(target))) {
        if (event.defaultPrevented || event.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
      }
      hide();
    };
    // A press inside an enterable card is on one of its controls.
    const onPointerOrContextMenu = (event: Event): void => {
      if (
        interactiveRef.current
        && event.target instanceof Node
        && (tooltipRef.current?.contains(event.target)
          || interactiveRef.current.getNestedSurface?.()?.contains(event.target)
          || (interactiveRef.current.dialogLabel && targetRef.current?.contains(event.target)))
      ) {
        return;
      }
      hide();
    };
    window.addEventListener("blur", hide);
    window.addEventListener("resize", hide);
    window.addEventListener("scroll", onScroll, { capture: true });
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerOrContextMenu, { capture: true });
    document.addEventListener("contextmenu", onPointerOrContextMenu, { capture: true });
    return () => {
      unsubscribeNativeDrag();
      if (anchorObserverRef.current === stopObserving) {
        anchorObserverRef.current = null;
      }
      clippingAncestorsRef.current = null;
      stopObserving();
      window.removeEventListener("blur", hide);
      window.removeEventListener("resize", hide);
      window.removeEventListener("scroll", onScroll, { capture: true });
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerOrContextMenu, { capture: true });
      document.removeEventListener("contextmenu", onPointerOrContextMenu, { capture: true });
    };
  }, [visible, hide, loseAnchor, observedTarget, scheduleAnchorSettle]);

  const tooltipNode =
    state && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={tooltipRef}
            role={interactive?.dialogLabel ? "dialog" : "tooltip"}
            aria-label={interactive?.dialogLabel}
            id={tooltipId}
            className={className}
            onMouseEnter={interactive ? () => {
              pointerInCardRef.current = true;
              if (cardLeaveGraceRef.current !== null) {
                window.clearTimeout(cardLeaveGraceRef.current);
                cardLeaveGraceRef.current = null;
              }
              interactiveRef.current?.onPointerEnter();
            } : undefined}
            // Leaving is never instant, moved anchor or not: until the grace
            // ends, the card is held. Then the owner's own grace closes an
            // unmoved card, and this one closes a card whose anchor moved
            // while it was held, pinned or not: it points at nothing now.
            onMouseLeave={interactive ? () => {
              pointerInCardRef.current = false;
              if (cardLeaveGraceRef.current !== null) {
                window.clearTimeout(cardLeaveGraceRef.current);
              }
              cardLeaveGraceRef.current = window.setTimeout(() => {
                cardLeaveGraceRef.current = null;
                if (anchorLostWhileHeldRef.current && !cardHoldsOperator()) {
                  closeVisibleRef.current();
                }
              }, HOVER_TRANSITION_GRACE_MS);
              interactiveRef.current?.onPointerLeave();
            } : undefined}
            onBlur={interactive ? (event) => {
              // A running leave grace decides when it ends.
              if (
                anchorLostWhileHeldRef.current
                && !pointerInCardRef.current
                && cardLeaveGraceRef.current === null
                && !event.currentTarget.contains(event.relatedTarget as Node | null)
              ) {
                closeVisible();
              }
            } : undefined}
            // The portal sits in its trigger's React tree, so presses in an
            // enterable card would bubble to the trigger's ancestors (a
            // thread row selects, renames, or starts a drag on them).
            onPointerDown={interactive ? stopReactPropagation : undefined}
            onMouseDown={interactive ? stopReactPropagation : undefined}
            onClick={interactive ? stopReactPropagation : undefined}
            onDoubleClick={interactive ? stopReactPropagation : undefined}
            onContextMenu={interactive ? stopReactPropagation : undefined}
            // The bounds narrow the class's own cap; they never replace it. An
            // inline `max-width` here would override the stylesheet's, and a
            // tooltip bounded by the whole composer row ran ~1800px wide.
            style={{
              position: "fixed",
              pointerEvents: interactive ? "auto" : undefined,
              left: positionRef.current?.left ?? state.left,
              ...(state.horizontalBounds
                ? {
                    [TOOLTIP_BOUNDS_WIDTH_PROPERTY]: `${tooltipBoundsWidth(
                      state.horizontalBounds,
                      window.innerWidth,
                    )}px`,
                  }
                : {}),
              ...(state.boundsHeight !== undefined
                ? { [TOOLTIP_BOUNDS_HEIGHT_PROPERTY]: `${state.boundsHeight}px` }
                : {}),
              top: positionRef.current?.top ?? state.top,
              visibility: (positionRef.current?.left ?? state.left) === undefined ? "hidden" : undefined,
            } as CSSProperties}
          >
            {typeof state.content === "string"
              ? <PathWrappingText text={state.content} />
              : state.content}
            {interactive?.bridge ? (
              <div ref={bridgeRef} aria-hidden="true" className="tooltip-hover-bridge" style={{ display: "none" }} />
            ) : null}
          </div>,
          document.body,
        )
      : null;

  const getElement = useCallback((): HTMLElement | null => tooltipRef.current, []);

  return {
    tooltipId,
    getElement,
    show,
    showAtPointer,
    movePointer,
    showAfterDelay,
    update,
    hide,
    cancelPendingDelay: clearHoverDelay,
    visible,
    tooltipNode,
  };
}

function horizontalBoundsMatch(
  a: TooltipState["horizontalBounds"],
  b: TooltipState["horizontalBounds"],
): boolean {
  return a?.left === b?.left && a?.right === b?.right;
}

function stopReactPropagation(event: { stopPropagation: () => void }): void {
  event.stopPropagation();
}

/** Beside the cursor, flipped to its left near the right edge and above it
 *  near the bottom, and kept on screen. Flipping, not clamping: a clamped
 *  tooltip slides under the pointer and covers what it points at. */
function pointerTooltipPosition(
  rect: { width: number; height: number },
  point: TooltipPoint,
  horizontalBounds: TooltipState["horizontalBounds"],
): { left: number; top: number } {
  const minLeft = Math.max(VIEWPORT_PADDING, horizontalBounds?.left ?? VIEWPORT_PADDING);
  const maxLeft = Math.max(
    minLeft,
    Math.min(
      window.innerWidth - VIEWPORT_PADDING,
      horizontalBounds?.right ?? window.innerWidth - VIEWPORT_PADDING,
    ) - rect.width,
  );
  const right = point.x + POINTER_OFFSET_X;
  const left = Math.min(
    maxLeft,
    Math.max(minLeft, right <= maxLeft ? right : point.x - POINTER_OFFSET_X - rect.width),
  );
  const viewportTop = portalViewportTop();
  const viewportBottom = window.innerHeight - VIEWPORT_PADDING;
  const below = point.y + POINTER_OFFSET_Y;
  const above = point.y - TOOLTIP_GAP - rect.height;
  const top = below + rect.height <= viewportBottom
    ? below
    : Math.max(viewportTop, above);
  return { left, top };
}
