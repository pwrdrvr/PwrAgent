/**
 * Reusable browser-side geometric and interaction invariant checks for
 * PwrAgent renderer surfaces.
 *
 * Each check returns structured `InvariantViolation` records naming the
 * violated law, surface, element selector, measured geometry, and expected
 * constraint so failures diagnose the root cause directly without needing
 * pixel-diff archaeology.
 */

export type RectSnapshot = {
  top: number;
  right: number;
  bottom: number;
  left: number;
  width: number;
  height: number;
};

export type InvariantViolation = {
  invariant:
    | "no-horizontal-overflow"
    | "control-clipped"
    | "interactive-hit-test"
    | "hidden-control-pointer"
    | "sticky-non-occlusion"
    | "scroll-anchor-stability"
    | "layout-box-preserved"
    | "focus-ring-containment"
    | "popover-viewport-bounds"
    | "pane-content-inset"
    | "stacked-section-gap"
    | "inline-icon-gap"
    | "select-browser-chrome"
    | "control-overlap"
    | "control-outside-bounds"
    | "text-overlap"
    | "text-clipped"
    | "primary-action-viewport"
    | "text-control-clearance";
  surface: string;
  target: string;
  detail: string;
  measured?: Record<string, number | string | boolean | null>;
};

export type ScrollAnchorSnapshot = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  distanceFromBottom: number;
  anchorKey: string | null;
  anchorViewportTop: number | null;
  preferredAnchorKey: string | null;
  preferredAnchorViewportTop: number | null;
};

const INTERACTIVE_SELECTOR = [
  "button",
  "a[href]",
  "input:not([type=\"hidden\"])",
  "select",
  "textarea",
  "summary",
  "[role=\"button\"]",
  "[role=\"link\"]",
  "[role=\"checkbox\"]",
  "[role=\"radio\"]",
  "[role=\"combobox\"]",
  "[role=\"switch\"]",
  "[role=\"slider\"]",
  "[role=\"tab\"]",
  "[role=\"menuitem\"]",
  "[role=\"menuitemcheckbox\"]",
  "[role=\"menuitemradio\"]",
  "[role=\"option\"]",
].join(", ");

export function describeElement(node: Element | null): string {
  if (!node) return "<null>";
  const tag = node.tagName.toLowerCase();
  const testId = node.getAttribute("data-testid");
  const ariaLabel = node.getAttribute("aria-label");
  const classes = [...node.classList].slice(0, 3).map((name) => `.${name}`).join("");
  const label = testId
    ? `[data-testid="${testId}"]`
    : ariaLabel
      ? `[aria-label="${ariaLabel.slice(0, 40)}"]`
      : "";
  return `${tag}${classes}${label}`;
}

export function rectSnapshot(rect: DOMRect): RectSnapshot {
  return {
    top: Number(rect.top.toFixed(2)),
    right: Number(rect.right.toFixed(2)),
    bottom: Number(rect.bottom.toFixed(2)),
    left: Number(rect.left.toFixed(2)),
    width: Number(rect.width.toFixed(2)),
    height: Number(rect.height.toFixed(2)),
  };
}

function isElementVisible(element: Element): boolean {
  if (typeof element.checkVisibility === "function") {
    return element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  }
  const style = getComputedStyle(element);
  return style.display !== "none"
    && style.visibility !== "hidden"
    && Number.parseFloat(style.opacity) > 0;
}

function clipsHorizontally(element: Element): boolean {
  return getComputedStyle(element).overflowX !== "visible";
}

function clippingHorizontalEdges(element: Element): { left: number; right: number } {
  const rect = element.getBoundingClientRect();
  const left = rect.left + element.clientLeft;
  return { left, right: left + element.clientWidth };
}

function horizontalOverflowPx(
  box: { left: number; right: number },
  bounds: { left: number; right: number },
): number {
  return Math.max(bounds.left - box.left, box.right - bounds.right);
}

/**
 * Law 1 — Zero unintended horizontal overflow & zero clipped controls.
 *
 * Checks that vertical scroll lanes inside `root` do not develop unintended
 * horizontal overflow (`scrollWidth > clientWidth + tolerance`) and that every
 * visible interactive control fits inside its surface and horizontally-clipping
 * ancestors (catches #5139 narrow-column blowouts and clipped rail controls).
 */
export function checkNoHorizontalOverflow(
  root: Element,
  options: {
    surface: string;
    tolerancePx?: number;
    allowHorizontalScrollSelector?: string;
    ignoreControlSelector?: string;
  },
): { violations: InvariantViolation[]; checkedLanes: number; checkedControls: number } {
  const tolerance = options.tolerancePx ?? 1.5;
  const violations: InvariantViolation[] = [];
  let checkedLanes = 0;
  let checkedControls = 0;

  for (const element of [root, ...root.querySelectorAll("*")]) {
    if (options.allowHorizontalScrollSelector && element.matches(options.allowHorizontalScrollSelector)) {
      continue;
    }
    const { overflowX, overflowY } = getComputedStyle(element);
    const isVerticalLane = overflowX !== "visible" && (overflowY === "auto" || overflowY === "scroll");
    const isAutoHorizontal = overflowX === "auto" || overflowX === "scroll";
    if (!isVerticalLane && !isAutoHorizontal) continue;
    // Skip elements whose own text is intentionally ellipsized in a single line.
    if (getComputedStyle(element).textOverflow === "ellipsis" && overflowX === "hidden") continue;
    checkedLanes += 1;
    const overflow = element.scrollWidth - element.clientWidth;
    if (overflow > tolerance) {
      violations.push({
        invariant: "no-horizontal-overflow",
        surface: options.surface,
        target: describeElement(element),
        detail: `Horizontal overflow of ${overflow.toFixed(1)}px (scrollWidth=${element.scrollWidth}, clientWidth=${element.clientWidth})`,
        measured: {
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
          overflowPx: Number(overflow.toFixed(1)),
        },
      });
    }
  }

  const surfaceBounds = clippingHorizontalEdges(root);
  for (const control of root.querySelectorAll(INTERACTIVE_SELECTOR)) {
    if (options.ignoreControlSelector && control.matches(options.ignoreControlSelector)) continue;
    if (!isElementVisible(control)) continue;
    const box = control.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) continue;
    checkedControls += 1;

    // Walk ancestors first so controls inside an intentionally horizontally-scrollable
    // container (e.g., `.thread-markdown__table-wrap`, `pre`) are exempt from outer
    // `surfaceBounds` clipping while still checking inner clipping ancestors.
    let exemptScrollAncestor: Element | null = null;
    if (options.allowHorizontalScrollSelector) {
      for (let parent = control.parentElement; parent && parent !== root.parentElement; parent = parent.parentElement) {
        if (parent.matches(options.allowHorizontalScrollSelector)) {
          exemptScrollAncestor = parent;
          break;
        }
      }
    }

    if (!exemptScrollAncestor) {
      const surfaceEscape = horizontalOverflowPx(box, surfaceBounds);
      if (surfaceEscape > tolerance) {
        violations.push({
          invariant: "control-clipped",
          surface: options.surface,
          target: describeElement(control),
          detail: `Control escapes ${options.surface} horizontal bounds by ${surfaceEscape.toFixed(1)}px`,
          measured: {
            controlLeft: Number(box.left.toFixed(1)),
            controlRight: Number(box.right.toFixed(1)),
            surfaceLeft: Number(surfaceBounds.left.toFixed(1)),
            surfaceRight: Number(surfaceBounds.right.toFixed(1)),
            escapePx: Number(surfaceEscape.toFixed(1)),
          },
        });
        continue;
      }
    }

    const stopAt = exemptScrollAncestor ?? root.parentElement;
    for (let parent = control.parentElement; parent && parent !== stopAt; parent = parent.parentElement) {
      if (!clipsHorizontally(parent)) continue;
      const clipEscape = horizontalOverflowPx(box, clippingHorizontalEdges(parent));
      if (clipEscape > tolerance) {
        violations.push({
          invariant: "control-clipped",
          surface: options.surface,
          target: describeElement(control),
          detail: `Control clipped by ancestor ${describeElement(parent)} by ${clipEscape.toFixed(1)}px`,
          measured: {
            ancestor: describeElement(parent),
            clipEscapePx: Number(clipEscape.toFixed(1)),
          },
        });
        break;
      }
    }
  }

  return { violations, checkedLanes, checkedControls };
}

/**
 * Law 2 — Unobscured interactive controls (`elementFromPoint` hit-testing).
 *
 * Every visible, enabled control matching `selector` inside the visible
 * viewport/clip rect must actually receive pointer hits at its center (and
 * optional inset corner probes). Catches sticky `::before` overlaps (#5166),
 * z-index inversions (#5117), and popover collisions.
 */
export function checkInteractiveHitTests(
  root: Element,
  options: {
    surface: string;
    selector?: string;
    clipElement?: Element | null;
    probeCorners?: boolean;
    ignoreSelector?: string;
    /**
     * Optional selector for full-row background overlay buttons (such as
     * `.thread-row__open`, `position: absolute; z-index: 0`) that deliberately
     * share their bounding box with sibling interactive controls (`z-index: 1`)
     * inside the same card container. When the center probe lands on a sibling
     * interactive control inside the same parent card, fallback probes verify
     * the overlay still has an unobscured hit region and no foreign occlusion.
     */
    overlayControlSelector?: string;
    /**
     * Optional selector for `position: sticky` chrome bands inside a vertical
     * scroll container (e.g. `.directory-row__header, .directory-row__thread-divider`).
     * Non-sticky controls scrolled under a sticky band in the same scrollport
     * are legitimately covered by that band; the sticky bands themselves are
     * still hit-tested so any occlusion of sticky chrome is caught.
     */
    stickyBandSelector?: string;
  },
): { violations: InvariantViolation[]; checked: number } {
  const violations: InvariantViolation[] = [];
  const controls = [...root.querySelectorAll<HTMLElement>(options.selector ?? INTERACTIVE_SELECTOR)];
  const clipRect = options.clipElement?.getBoundingClientRect();
  let checked = 0;

  for (const control of controls) {
    if (options.ignoreSelector && control.matches(options.ignoreSelector)) continue;
    if (!isElementVisible(control)) continue;
    if (control.matches(":disabled") || control.getAttribute("aria-disabled") === "true") continue;
    if (getComputedStyle(control).pointerEvents === "none") continue;

    const rect = control.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) continue;

    let minX = Math.max(0, clipRect ? clipRect.left : 0);
    let maxX = Math.min(window.innerWidth, clipRect ? clipRect.right : window.innerWidth);
    let minY = Math.max(0, clipRect ? clipRect.top : 0);
    let maxY = Math.min(window.innerHeight, clipRect ? clipRect.bottom : window.innerHeight);

    // Intersect with any scrollable ancestor's visible scrollport so items
    // scrolled off-screen inside a nested pane (e.g. a stacked queue rail
    // above a detail drawer) are not mistakenly probed over the sibling pane.
    // Stop at any `position: fixed` ancestor because fixed layers escape outer
    // scrolling ancestors.
    const computedStyle = getComputedStyle(control);
    let scrollAncestor: Element | null = null;
    if (computedStyle.position !== "fixed") {
      for (let anc = control.parentElement; anc && anc !== document.documentElement; anc = anc.parentElement) {
        const ancStyle = getComputedStyle(anc);
        const clipsScrollX = ancStyle.overflowX === "auto" || ancStyle.overflowX === "scroll";
        const clipsScrollY = ancStyle.overflowY === "auto" || ancStyle.overflowY === "scroll";
        if (clipsScrollX || clipsScrollY) {
          if (!scrollAncestor && clipsScrollY) scrollAncestor = anc;
          const ancRect = anc.getBoundingClientRect();
          if (clipsScrollX) {
            const innerLeft = ancRect.left + anc.clientLeft;
            minX = Math.max(minX, innerLeft);
            maxX = Math.min(maxX, innerLeft + anc.clientWidth);
          }
          if (clipsScrollY) {
            const innerTop = ancRect.top + anc.clientTop;
            minY = Math.max(minY, innerTop);
            maxY = Math.min(maxY, innerTop + anc.clientHeight);
          }
        }
        if (ancStyle.position === "fixed") {
          break;
        }
      }
    }

    // Only hit-test controls that are scrolled into the visible clip region.
    if (rect.right <= minX + 1 || rect.left >= maxX - 1 || rect.bottom <= minY + 1 || rect.top >= maxY - 1) {
      continue;
    }

    const cx = Math.min(Math.max(rect.left + rect.width / 2, minX + 1), maxX - 1);
    const cy = Math.min(Math.max(rect.top + rect.height / 2, minY + 1), maxY - 1);
    const parentStyle = control.parentElement ? getComputedStyle(control.parentElement) : null;
    const parentClips = parentStyle !== null
      && (parentStyle.overflowX === "hidden" || parentStyle.overflowX === "clip"
        || parentStyle.overflowY === "hidden" || parentStyle.overflowY === "clip");
    const cornerRadius = Math.min(
      Math.max(
        Number.parseFloat(computedStyle.borderTopLeftRadius) || 0,
        Number.parseFloat(computedStyle.borderBottomRightRadius) || 0,
        parentClips ? (Number.parseFloat(parentStyle.borderTopLeftRadius) || 0) : 0,
        parentClips ? (Number.parseFloat(parentStyle.borderBottomRightRadius) || 0) : 0,
      ),
      rect.width / 2,
      rect.height / 2,
    );
    // Enter the painted interior past a rounded corner's 45° arc (r * (1 - 1/sqrt(2)) ≈ 0.293r).
    const radiusInset = Math.ceil(cornerRadius * 0.35) + 1;
    const insetX = Math.min(Math.max(3, radiusInset), rect.width / 3);
    const insetY = Math.min(Math.max(3, radiusInset), rect.height / 3);
    const probes: Array<{ label: string; x: number; y: number }> = [{ label: "center", x: cx, y: cy }];
    if (options.probeCorners && rect.width >= 10 && rect.height >= 10) {
      probes.push(
        { label: "top-left", x: rect.left + insetX, y: rect.top + insetY },
        { label: "bottom-right", x: rect.right - insetX, y: rect.bottom - insetY },
      );
    }

    const isOwnControlHit = (hit: Element | null): boolean =>
      hit !== null && (
        control.contains(hit)
        || (hit instanceof HTMLLabelElement && hit.control === control)
      );

    const isOverlayControl = Boolean(options.overlayControlSelector && control.matches(options.overlayControlSelector));
    const cardContainer = isOverlayControl ? control.parentElement : null;
    const isSiblingInteractiveHit = (hit: Element | null): boolean => {
      if (!hit || !cardContainer) return false;
      const interactive = hit.closest(INTERACTIVE_SELECTOR);
      return interactive !== null
        && interactive !== control
        && cardContainer.contains(interactive)
        && !interactive.contains(control);
    };

    const isStickyBandControl = Boolean(
      options.stickyBandSelector && control.closest(options.stickyBandSelector),
    );
    const isScrolledBehindStickyBand = (hit: Element | null): boolean => {
      if (!hit || !options.stickyBandSelector || isStickyBandControl || !scrollAncestor) return false;
      const band = hit.closest(options.stickyBandSelector);
      if (!band || !scrollAncestor.contains(band)) return false;
      return getComputedStyle(band).position === "sticky";
    };

    checked += 1;
    for (const probe of probes) {
      if (probe.x < minX + 0.5 || probe.x >= maxX - 0.5 || probe.y < minY + 0.5 || probe.y >= maxY - 0.5) continue;
      const hit = document.elementFromPoint(probe.x, probe.y);
      // `control.contains(hit)` is reflexive (`hit === control` is true) and
      // accepts child icons/labels inside `control`, while rejecting ancestor
      // wrappers or overlays that occlude `control`.
      if (isOwnControlHit(hit) || isScrolledBehindStickyBand(hit)) continue;

      if (isOverlayControl && probe.label === "center" && isSiblingInteractiveHit(hit)) {
        const visLeft = Math.max(rect.left + 2, minX + 1);
        const visRight = Math.min(rect.right - 2, maxX - 1);
        const visWidth = visRight - visLeft;
        let foundOwnHit = false;
        let foreignHit: { x: number; y: number; hit: Element | null } | null = null;
        if (visWidth > 4) {
          for (const frac of [0.3, 0.22, 0.4, 0.65]) {
            const fx = visLeft + visWidth * frac;
            const fallbackHit = document.elementFromPoint(fx, cy);
            if (isOwnControlHit(fallbackHit)) {
              foundOwnHit = true;
              break;
            }
            if (!fallbackHit || !cardContainer?.contains(fallbackHit)) {
              foreignHit = { x: fx, y: cy, hit: fallbackHit };
              break;
            }
          }
        }
        if (foundOwnHit) continue;
        if (foreignHit) {
          violations.push({
            invariant: "interactive-hit-test",
            surface: options.surface,
            target: describeElement(control),
            detail: `Overlay fallback probe at (${Math.round(foreignHit.x)},${Math.round(foreignHit.y)}) hit foreign element ${describeElement(foreignHit.hit)} instead of ${describeElement(control)}`,
            measured: {
              probe: "overlay-fallback",
              x: Math.round(foreignHit.x),
              y: Math.round(foreignHit.y),
              hitElement: describeElement(foreignHit.hit),
            },
          });
          break;
        }
      }

      violations.push({
        invariant: "interactive-hit-test",
        surface: options.surface,
        target: describeElement(control),
        detail: `Probe (${probe.label} at ${Math.round(probe.x)},${Math.round(probe.y)}) hit ${describeElement(hit)} instead of ${describeElement(control)}`,
        measured: {
          probe: probe.label,
          x: Math.round(probe.x),
          y: Math.round(probe.y),
          hitElement: describeElement(hit),
        },
      });
      break;
    }
  }

  return { violations, checked };
}

/**
 * Law 3 — Hidden hover-reveal controls never pin/float over content to steal pointer hits.
 *
 * Opacity-0 action rows (e.g., `.transcript-message__answer-actions` when not
 * hovered) must either disable pointer-events or stay static in normal flow
 * rather than pinning (`sticky`/`fixed`/`absolute`) over prose (#5140).
 */
export function checkHiddenControlsTakeNoPointer(
  root: Element,
  options: {
    surface: string;
    selector: string;
  },
): { violations: InvariantViolation[]; checked: number } {
  const violations: InvariantViolation[] = [];
  let checked = 0;

  for (const el of root.querySelectorAll<HTMLElement>(options.selector)) {
    const style = getComputedStyle(el);
    if (Number.parseFloat(style.opacity) > 0.01) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) continue;
    if (rect.bottom <= 0 || rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth) {
      continue;
    }
    checked += 1;
    const isOverlayPosition = style.position === "sticky"
      || style.position === "fixed"
      || style.position === "absolute";
    if (!isOverlayPosition) continue;
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (hit && el.contains(hit)) {
      violations.push({
        invariant: "hidden-control-pointer",
        surface: options.surface,
        target: describeElement(el),
        detail: `Opacity-0 ${style.position} control intercepted pointer hit at (${Math.round(rect.left + rect.width / 2)},${Math.round(rect.top + rect.height / 2)}) with pointer-events=${style.pointerEvents}`,
        measured: {
          opacity: style.opacity,
          position: style.position,
          pointerEvents: style.pointerEvents,
          hitElement: describeElement(hit),
        },
      });
    }
  }

  return { violations, checked };
}

/**
 * Law 4 — Sticky header/divider non-occlusion and stacking hierarchy.
 *
 * Verifies that:
 * 1. Every stuck header inside `scroller` wins `elementFromPoint` over rows
 *    scrolling underneath it (no z-index bleed-through).
 * 2. Designated floating chrome controls (e.g. jump-to-latest button, #5117)
 *    win `elementFromPoint` even when overlapping a sticky header.
 */
export function checkStickyNonOcclusion(
  scroller: Element,
  options: {
    surface: string;
    stickySelector: string;
    floatingChromeSelector?: string;
  },
): { violations: InvariantViolation[]; checkedSticky: number; checkedChrome: number } {
  const violations: InvariantViolation[] = [];
  const clip = scroller.getBoundingClientRect();
  let checkedSticky = 0;
  let checkedChrome = 0;

  const floatingChrome = options.floatingChromeSelector
    ? [...document.querySelectorAll<HTMLElement>(options.floatingChromeSelector)]
      .filter((node) => isElementVisible(node))
    : [];

  for (const chrome of floatingChrome) {
    const rect = chrome.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) continue;
    checkedChrome += 1;
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    if (!hit || !chrome.contains(hit)) {
      violations.push({
        invariant: "sticky-non-occlusion",
        surface: options.surface,
        target: describeElement(chrome),
        detail: `Floating chrome occluded by ${describeElement(hit)} at (${Math.round(cx)},${Math.round(cy)})`,
        measured: {
          hitElement: describeElement(hit),
          chromeZIndex: getComputedStyle(chrome).zIndex,
        },
      });
    }
  }

  for (const sticky of scroller.querySelectorAll<HTMLElement>(options.stickySelector)) {
    if (!isElementVisible(sticky)) continue;
    const band = sticky.getBoundingClientRect();
    if (band.height < 2 || band.bottom <= clip.top + 1 || band.top >= clip.bottom - 1) continue;
    checkedSticky += 1;
    const y = Math.min(Math.max(band.top + band.height / 2, clip.top + 2), clip.bottom - 2);
    const x = band.left + Math.min(24, band.width / 2);
    // Ignore probe points intentionally covered by higher-priority floating chrome.
    const coveredByChrome = floatingChrome.some((chrome) => {
      const r = chrome.getBoundingClientRect();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    });
    if (coveredByChrome) continue;
    const hit = document.elementFromPoint(x, y);
    if (!hit || !sticky.contains(hit)) {
      violations.push({
        invariant: "sticky-non-occlusion",
        surface: options.surface,
        target: describeElement(sticky),
        detail: `Sticky band hit ${describeElement(hit)} instead of itself at (${Math.round(x)},${Math.round(y)})`,
        measured: {
          hitElement: describeElement(hit),
          bandTop: Number(band.top.toFixed(1)),
          clipTop: Number(clip.top.toFixed(1)),
        },
      });
    }
  }

  return { violations, checkedSticky, checkedChrome };
}

/**
 * Law 5 — Scroll-anchor stability when scrolled up during live appends (#5115).
 */
export function captureScrollAnchor(
  scroller: HTMLElement,
  itemSelector: string,
  keyAttribute: string,
  preferredKey?: string | null,
): ScrollAnchorSnapshot {
  const scrollerRect = scroller.getBoundingClientRect();
  let anchorKey: string | null = null;
  let anchorViewportTop: number | null = null;
  let preferredAnchorViewportTop: number | null = null;

  for (const item of scroller.querySelectorAll<HTMLElement>(itemSelector)) {
    const rect = item.getBoundingClientRect();
    const key = item.getAttribute(keyAttribute);
    if (preferredKey && key === preferredKey) {
      preferredAnchorViewportTop = Number((rect.top - scrollerRect.top).toFixed(2));
    }
    if (anchorKey === null && rect.bottom > scrollerRect.top + 4 && rect.top < scrollerRect.bottom - 4) {
      anchorKey = key;
      anchorViewportTop = Number((rect.top - scrollerRect.top).toFixed(2));
    }
  }

  return {
    scrollTop: scroller.scrollTop,
    scrollHeight: scroller.scrollHeight,
    clientHeight: scroller.clientHeight,
    distanceFromBottom: Math.max(0, scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop),
    anchorKey,
    anchorViewportTop,
    preferredAnchorKey: preferredKey ?? null,
    preferredAnchorViewportTop,
  };
}

export function checkScrollAnchorStability(
  before: ScrollAnchorSnapshot,
  after: ScrollAnchorSnapshot,
  options: {
    surface: string;
    tolerancePx?: number;
  },
): InvariantViolation[] {
  const tolerance = options.tolerancePx ?? 1.5;
  const violations: InvariantViolation[] = [];
  const scrollDelta = Math.abs(after.scrollTop - before.scrollTop);
  if (scrollDelta > tolerance) {
    violations.push({
      invariant: "scroll-anchor-stability",
      surface: options.surface,
      target: "scroller.scrollTop",
      detail: `Scrolled-up viewport jumped by ${scrollDelta.toFixed(1)}px (before=${before.scrollTop}, after=${after.scrollTop})`,
      measured: {
        beforeScrollTop: before.scrollTop,
        afterScrollTop: after.scrollTop,
        deltaPx: Number(scrollDelta.toFixed(1)),
      },
    });
  }
  if (before.anchorKey !== null) {
    if (after.anchorKey !== before.anchorKey) {
      const shiftedPx = before.anchorViewportTop !== null && after.preferredAnchorViewportTop !== null
        ? Number(Math.abs(after.preferredAnchorViewportTop - before.anchorViewportTop).toFixed(1))
        : null;
      violations.push({
        invariant: "scroll-anchor-stability",
        surface: options.surface,
        target: before.anchorKey,
        detail: shiftedPx !== null
          ? `Anchored row "${before.anchorKey}" shifted by ${shiftedPx}px and was replaced at the top of the viewport by "${after.anchorKey ?? "<none>"}"`
          : `Anchored row "${before.anchorKey}" disappeared from the viewport and was replaced by "${after.anchorKey ?? "<none>"}"`,
        measured: {
          beforeAnchorKey: before.anchorKey,
          afterAnchorKey: after.anchorKey,
          beforeTop: before.anchorViewportTop,
          afterPreferredTop: after.preferredAnchorViewportTop,
          deltaPx: shiftedPx,
        },
      });
    } else if (before.anchorViewportTop !== null && after.anchorViewportTop !== null) {
      const anchorDelta = Math.abs(after.anchorViewportTop - before.anchorViewportTop);
      if (anchorDelta > tolerance) {
        violations.push({
          invariant: "scroll-anchor-stability",
          surface: options.surface,
          target: before.anchorKey,
          detail: `Anchored row "${before.anchorKey}" shifted by ${anchorDelta.toFixed(1)}px during live append`,
          measured: {
            beforeTop: before.anchorViewportTop,
            afterTop: after.anchorViewportTop,
            deltaPx: Number(anchorDelta.toFixed(1)),
          },
        });
      }
    }
  }
  return violations;
}

/**
 * Law 6 — Critical layout boxes remain non-collapsed through state transitions (#5182).
 */
export function checkLayoutBoxPreserved(
  checks: Array<{
    surface: string;
    selector: string;
    minWidth: number;
    minHeight: number;
  }>,
): InvariantViolation[] {
  const violations: InvariantViolation[] = [];
  for (const spec of checks) {
    const el = document.querySelector<HTMLElement>(spec.selector);
    if (!el) {
      violations.push({
        invariant: "layout-box-preserved",
        surface: spec.surface,
        target: spec.selector,
        detail: `Required layout region "${spec.selector}" is missing from the DOM`,
      });
      continue;
    }
    const rect = el.getBoundingClientRect();
    const visible = isElementVisible(el);
    if (!visible || rect.width < spec.minWidth || rect.height < spec.minHeight) {
      violations.push({
        invariant: "layout-box-preserved",
        surface: spec.surface,
        target: spec.selector,
        detail: `Box collapsed or hidden (visible=${visible}, ${rect.width.toFixed(1)}x${rect.height.toFixed(1)}px, min=${spec.minWidth}x${spec.minHeight}px)`,
        measured: {
          visible,
          width: Number(rect.width.toFixed(1)),
          height: Number(rect.height.toFixed(1)),
          minWidth: spec.minWidth,
          minHeight: spec.minHeight,
        },
      });
    }
  }
  return violations;
}

/**
 * Law 7 — Focus-ring containment & non-clipping (#5166).
 *
 * Requires genuine keyboard `:focus-visible` modality (caller should trigger
 * keyboard focus via Playwright `page.keyboard` before calling) so CSS
 * `:focus-visible` outlines actually paint and cannot silently collapse to 0.
 */
export function checkFocusRingContainment(
  element: HTMLElement,
  clipRoot: Element,
  options: {
    surface: string;
    nextSiblingBarrier?: Element | null;
    tolerancePx?: number;
    alreadyFocused?: boolean;
    requireFocusVisible?: boolean;
    requireOutline?: boolean;
  },
): InvariantViolation[] {
  const tolerance = options.tolerancePx ?? 1;
  const requireFocusVisible = options.requireFocusVisible ?? true;
  const requireOutline = options.requireOutline ?? true;
  const violations: InvariantViolation[] = [];

  if (!options.alreadyFocused) {
    element.focus({ preventScroll: true });
  }
  try {
    if (requireFocusVisible && !element.matches(":focus-visible")) {
      violations.push({
        invariant: "focus-ring-containment",
        surface: options.surface,
        target: describeElement(element),
        detail: "Element did not match :focus-visible; enter keyboard focus modality before measuring focus-ring containment",
        measured: {
          isActiveElement: document.activeElement === element,
          matchesFocusVisible: false,
        },
      });
      return violations;
    }

    const style = getComputedStyle(element);
    if (requireOutline && style.outlineStyle === "none") {
      violations.push({
        invariant: "focus-ring-containment",
        surface: options.surface,
        target: describeElement(element),
        detail: "Element has outline-style: none while :focus-visible; no focus ring is painted",
        measured: {
          outlineStyle: style.outlineStyle,
          outlineWidth: style.outlineWidth,
          outlineOffset: style.outlineOffset,
        },
      });
      return violations;
    }

    const outlineWidth = style.outlineStyle === "none" ? 0 : Number.parseFloat(style.outlineWidth) || 0;
    const outlineOffset = style.outlineStyle === "none" ? 0 : Number.parseFloat(style.outlineOffset) || 0;
    const ringOutset = Math.max(0, outlineWidth + outlineOffset);

    const rect = element.getBoundingClientRect();
    const clip = clipRoot.getBoundingClientRect();
    const ringTop = rect.top - ringOutset;
    const ringBottom = rect.bottom + ringOutset;
    const ringLeft = rect.left - ringOutset;
    const ringRight = rect.right + ringOutset;

    if (
      ringTop < clip.top - tolerance
      || ringBottom > clip.bottom + tolerance
      || ringLeft < clip.left - tolerance
      || ringRight > clip.right + tolerance
    ) {
      violations.push({
        invariant: "focus-ring-containment",
        surface: options.surface,
        target: describeElement(element),
        detail: `Focus ring [${ringLeft.toFixed(1)}, ${ringTop.toFixed(1)}, ${ringRight.toFixed(1)}, ${ringBottom.toFixed(1)}] escapes clip [${clip.left.toFixed(1)}, ${clip.top.toFixed(1)}, ${clip.right.toFixed(1)}, ${clip.bottom.toFixed(1)}]`,
        measured: { ringOutset, outlineWidth, outlineOffset },
      });
    }

    if (options.nextSiblingBarrier) {
      const barrierRect = options.nextSiblingBarrier.getBoundingClientRect();
      if (ringBottom > barrierRect.top + tolerance) {
        violations.push({
          invariant: "focus-ring-containment",
          surface: options.surface,
          target: describeElement(element),
          detail: `Focus ring bottom (${ringBottom.toFixed(1)}px) extends into adjacent barrier ${describeElement(options.nextSiblingBarrier)} (top=${barrierRect.top.toFixed(1)}px)`,
          measured: {
            ringBottom: Number(ringBottom.toFixed(1)),
            barrierTop: Number(barrierRect.top.toFixed(1)),
            ringOutset,
            outlineWidth,
            outlineOffset,
          },
        });
      }
    }
  } finally {
    if (!options.alreadyFocused) {
      element.blur();
    }
  }
  return violations;
}

/**
 * Law 8 — Popover stays within viewport bounds (and optionally keeps stable box).
 */
export function checkPopoverViewportBounds(
  popover: HTMLElement,
  options: {
    surface: string;
    expectedBox?: RectSnapshot;
    tolerancePx?: number;
  },
): InvariantViolation[] {
  const tolerance = options.tolerancePx ?? 1.5;
  const violations: InvariantViolation[] = [];
  const rect = popover.getBoundingClientRect();

  if (
    rect.left < -tolerance
    || rect.top < -tolerance
    || rect.right > window.innerWidth + tolerance
    || rect.bottom > window.innerHeight + tolerance
  ) {
    violations.push({
      invariant: "popover-viewport-bounds",
      surface: options.surface,
      target: describeElement(popover),
      detail: `Popover [${rect.left.toFixed(1)}, ${rect.top.toFixed(1)}, ${rect.right.toFixed(1)}, ${rect.bottom.toFixed(1)}] escapes viewport ${window.innerWidth}x${window.innerHeight}`,
      measured: {
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        left: Number(rect.left.toFixed(1)),
        top: Number(rect.top.toFixed(1)),
        right: Number(rect.right.toFixed(1)),
        bottom: Number(rect.bottom.toFixed(1)),
      },
    });
  }

  if (options.expectedBox) {
    const dx = Math.abs(rect.left - options.expectedBox.left);
    const dy = Math.abs(rect.top - options.expectedBox.top);
    const dw = Math.abs(rect.width - options.expectedBox.width);
    const dh = Math.abs(rect.height - options.expectedBox.height);
    if (Math.max(dx, dy, dw, dh) > tolerance) {
      violations.push({
        invariant: "popover-viewport-bounds",
        surface: options.surface,
        target: describeElement(popover),
        detail: `Popover box shifted/resized while filtering (dx=${dx.toFixed(1)}, dy=${dy.toFixed(1)}, dw=${dw.toFixed(1)}, dh=${dh.toFixed(1)})`,
        measured: { dx, dy, dw, dh },
      });
    }
  }

  return violations;
}

function clipToHorizontalAncestors(
  element: Element,
  stopAt: Element,
  box: { left: number; right: number },
): { left: number; right: number } {
  let left = box.left;
  let right = box.right;
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (clipsHorizontally(node)) {
      const edges = clippingHorizontalEdges(node);
      left = Math.max(left, edges.left);
      right = Math.min(right, edges.right);
    }
    if (node === stopAt) break;
  }
  return { left, right };
}

function hasVisibleBorder(style: CSSStyleDeclaration): boolean {
  return (["Top", "Right", "Bottom", "Left"] as const).some((side) => {
    const width = Number.parseFloat(style.getPropertyValue(`border-${side.toLowerCase()}-width`));
    const lineStyle = style.getPropertyValue(`border-${side.toLowerCase()}-style`);
    const color = style.getPropertyValue(`border-${side.toLowerCase()}-color`);
    return width > 0
      && lineStyle !== "none"
      && lineStyle !== "hidden"
      && color !== "transparent"
      // Zero alpha in legacy (`, 0)`) or modern (`/ 0)`) color syntax.
      && !/(?:,|\/)\s*0\)$/.test(color);
  });
}

/**
 * Law 9 — Detail panes keep their content off the pane edges.
 *
 * A detail pane (a Factory drawer, a split-view detail column) sits against a
 * split divider on one side and the window edge on the other. Every visible
 * glyph and every bordered box inside it must keep at least `minInset` from
 * the pane's inner left and right edges; only the pane's own full-bleed bands
 * (`fullBleedSelector`, such as a header strip or the scroller that owns the
 * padding) may touch them. The closest content must also sit no farther than
 * `maxInset` from the left edge, which catches a second wrapper padding the
 * pane again. Measures text through `Range` rects, clipped by horizontally
 * clipping ancestors, so ellipsized text is judged by what paints.
 */
export function checkPaneContentInsets(
  pane: Element,
  options: {
    surface: string;
    minInset: number;
    maxInset?: number;
    minTopInset?: number;
    fullBleedSelector?: string;
    tolerancePx?: number;
  },
): {
  violations: InvariantViolation[];
  checkedBoxes: number;
  minLeftInset: number;
  minRightInset: number;
  minTopInset: number;
} {
  const tolerance = options.tolerancePx ?? 0.5;
  const paneRect = pane.getBoundingClientRect();
  const innerLeft = paneRect.left + pane.clientLeft;
  const innerRight = paneRect.right - Number.parseFloat(getComputedStyle(pane).borderRightWidth || "0");
  const innerTop = paneRect.top + pane.clientTop;
  const violations: InvariantViolation[] = [];
  const offenders = new Map<string, { left: number; right: number; top: number }>();
  let checkedBoxes = 0;
  let minLeftInset = Number.POSITIVE_INFINITY;
  let minRightInset = Number.POSITIVE_INFINITY;
  let minTopInset = Number.POSITIVE_INFINITY;

  const measure = (owner: Element, rect: { left: number; right: number; top: number; bottom: number }) => {
    const clipped = clipToHorizontalAncestors(owner, pane, rect);
    if (clipped.right - clipped.left < 1 || rect.bottom - rect.top < 1) return;
    checkedBoxes += 1;
    const left = clipped.left - innerLeft;
    const right = innerRight - clipped.right;
    const top = rect.top - innerTop;
    minLeftInset = Math.min(minLeftInset, left);
    minRightInset = Math.min(minRightInset, right);
    minTopInset = Math.min(minTopInset, top);
    if (left < options.minInset - tolerance || right < options.minInset - tolerance) {
      const key = describeElement(owner);
      const prior = offenders.get(key);
      offenders.set(key, {
        left: Math.min(prior?.left ?? left, left),
        right: Math.min(prior?.right ?? right, right),
        top: Math.min(prior?.top ?? top, top),
      });
    }
  };

  const walker = document.createTreeWalker(pane, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.trim()) continue;
    const owner = node.parentElement;
    if (!owner || !isElementVisible(owner)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) measure(owner, rect);
  }

  for (const element of pane.querySelectorAll("*")) {
    if (options.fullBleedSelector && element.matches(options.fullBleedSelector)) continue;
    if (!isElementVisible(element)) continue;
    if (!hasVisibleBorder(getComputedStyle(element))) continue;
    measure(element, element.getBoundingClientRect());
  }

  for (const [target, inset] of offenders) {
    violations.push({
      invariant: "pane-content-inset",
      surface: options.surface,
      target,
      detail: `Content sits ${inset.left.toFixed(1)}px from the pane's left edge and ${inset.right.toFixed(1)}px from its right edge; expected at least ${options.minInset}px`,
      measured: {
        leftInset: Number(inset.left.toFixed(1)),
        rightInset: Number(inset.right.toFixed(1)),
        topInset: Number(inset.top.toFixed(1)),
        minInset: options.minInset,
      },
    });
  }
  if (checkedBoxes > 0 && options.maxInset !== undefined && minLeftInset > options.maxInset + tolerance) {
    violations.push({
      invariant: "pane-content-inset",
      surface: options.surface,
      target: describeElement(pane),
      detail: `The closest content sits ${minLeftInset.toFixed(1)}px from the pane's left edge; more than ${options.maxInset}px means the pane is padded twice`,
      measured: { minLeftInset: Number(minLeftInset.toFixed(1)), maxInset: options.maxInset },
    });
  }
  if (checkedBoxes > 0 && options.minTopInset !== undefined && minTopInset < options.minTopInset - tolerance) {
    violations.push({
      invariant: "pane-content-inset",
      surface: options.surface,
      target: describeElement(pane),
      detail: `The first content sits ${minTopInset.toFixed(1)}px below the pane's top edge; expected at least ${options.minTopInset}px`,
      measured: { minTopInset: Number(minTopInset.toFixed(1)), expected: options.minTopInset },
    });
  }
  return { violations, checkedBoxes, minLeftInset, minRightInset, minTopInset };
}

/**
 * Law 10 — Stacked sections in a column keep a visible gap.
 *
 * Consecutive visible in-flow children of `container` that stack vertically
 * (the next one starts at or below the previous one's top) must leave at
 * least `minGap` between them, so bordered cards and hint lines never butt
 * against one another.
 */
export function checkStackedSectionGaps(
  container: Element,
  options: { surface: string; minGap: number; tolerancePx?: number },
): { violations: InvariantViolation[]; checkedPairs: number } {
  const tolerance = options.tolerancePx ?? 0.5;
  const children = [...container.children].filter((child) => {
    if (!isElementVisible(child)) return false;
    const position = getComputedStyle(child).position;
    if (position === "absolute" || position === "fixed") return false;
    const rect = child.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  });
  const violations: InvariantViolation[] = [];
  let checkedPairs = 0;
  for (let index = 1; index < children.length; index += 1) {
    const prev = children[index - 1]!.getBoundingClientRect();
    const next = children[index]!.getBoundingClientRect();
    if (next.top < prev.top + 1) continue;
    checkedPairs += 1;
    const gap = next.top - prev.bottom;
    if (gap < options.minGap - tolerance) {
      violations.push({
        invariant: "stacked-section-gap",
        surface: options.surface,
        target: `${describeElement(children[index - 1]!)} → ${describeElement(children[index]!)}`,
        detail: `Sections are ${gap.toFixed(1)}px apart; expected at least ${options.minGap}px`,
        measured: { gap: Number(gap.toFixed(1)), minGap: options.minGap },
      });
    }
  }
  return { violations, checkedPairs };
}

/**
 * Law 11 — A leading icon keeps a gap before the text it labels.
 *
 * Measures from the icon's right edge to the first painted glyph of `text`.
 */
export function checkInlineIconGap(
  icon: Element,
  text: Element,
  options: { surface: string; minGap: number; tolerancePx?: number },
): { violations: InvariantViolation[]; gap: number | null } {
  const tolerance = options.tolerancePx ?? 0.5;
  const range = document.createRange();
  range.selectNodeContents(text);
  const first = [...range.getClientRects()].find((rect) => rect.width > 0);
  if (!first) {
    return {
      gap: null,
      violations: [{
        invariant: "inline-icon-gap",
        surface: options.surface,
        target: describeElement(text),
        detail: "Text has no painted glyphs to measure",
      }],
    };
  }
  const gap = first.left - icon.getBoundingClientRect().right;
  const violations: InvariantViolation[] = gap < options.minGap - tolerance
    ? [{
      invariant: "inline-icon-gap",
      surface: options.surface,
      target: `${describeElement(icon)} → ${describeElement(text)}`,
      detail: `Icon sits ${gap.toFixed(1)}px from its text; expected at least ${options.minGap}px`,
      measured: { gap: Number(gap.toFixed(1)), minGap: options.minGap },
    }]
    : [];
  return { violations, gap };
}

/**
 * Law 12 — No Select trigger wears the browser's button chrome.
 *
 * `Select` (components/Select.tsx) renders a `<button>` that takes its
 * chrome from the surface it sits in. A trigger no surface rule reached drew
 * the user agent's gray fill and outset border: a browser-default control in
 * the middle of a Settings card. The oracle is a bare `<button>` measured in
 * the same document; a trigger matching its fill or border style fails.
 */
export function checkNoBrowserDefaultSelectChrome(
  root: Element,
  options: { surface: string },
): { violations: InvariantViolation[]; checked: number } {
  // On `body` with every author declaration reverted, so a surface's own
  // `button` rule cannot stand in for the user agent's chrome.
  const reference = document.createElement("button");
  reference.type = "button";
  reference.textContent = "Reference";
  reference.style.setProperty("all", "revert");
  document.body.appendChild(reference);
  const referenceStyle = getComputedStyle(reference);
  const browserFill = referenceStyle.backgroundColor;
  const browserBorder = referenceStyle.borderTopStyle;
  reference.remove();

  const violations: InvariantViolation[] = [];
  let checked = 0;
  for (const trigger of root.querySelectorAll(".select-trigger")) {
    if (!isElementVisible(trigger)) continue;
    checked += 1;
    const style = getComputedStyle(trigger);
    if (
      style.backgroundColor === browserFill
      || style.borderTopStyle === browserBorder
    ) {
      violations.push({
        invariant: "select-browser-chrome",
        surface: options.surface,
        target: describeElement(trigger),
        detail: `Select trigger draws the browser's button chrome (fill ${style.backgroundColor}, border ${style.borderTopStyle})`,
        measured: {
          backgroundColor: style.backgroundColor,
          borderTopStyle: style.borderTopStyle,
          browserFill,
          browserBorder,
        },
      });
    }
  }
  return { violations, checked };
}

/**
 * Law 11 — Sibling controls never overlap.
 *
 * Every visible unit matched by `selector` inside `root` (a toolbar control,
 * a segmented group, a status label) owns its own box: no two units whose
 * boxes are not nested may intersect by more than `tolerancePx` on both axes.
 * Units must also stay inside `root`'s box and the viewport, so a bar that
 * pushes a control off its edge or below its bottom border fails too.
 *
 * A symmetric `minmax(0, 1fr) auto minmax(0, 1fr)` toolbar grid whose side
 * cluster is wider than its track paints that cluster over the centre tabs
 * (Factory's Kanban | Timeline over Queue | Board | Backlog); hit tests at a
 * control's centre can miss it when the intruder covers only an edge.
 */
export function checkNoControlOverlap(
  root: Element,
  options: { surface: string; selector: string; tolerancePx?: number },
): { violations: InvariantViolation[]; checkedUnits: number; checkedPairs: number } {
  const tolerance = options.tolerancePx ?? 0.5;
  const units = [...root.querySelectorAll(options.selector)].filter((unit) => {
    if (!isElementVisible(unit)) return false;
    const rect = unit.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  });
  const violations: InvariantViolation[] = [];
  const rootRect = root.getBoundingClientRect();
  const viewportWidth = document.documentElement.clientWidth;
  let checkedPairs = 0;
  for (const unit of units) {
    const rect = unit.getBoundingClientRect();
    const escape = Math.max(
      rootRect.left - rect.left,
      rect.right - rootRect.right,
      rootRect.top - rect.top,
      rect.bottom - rootRect.bottom,
      -rect.left,
      rect.right - viewportWidth,
    );
    if (escape > tolerance) {
      violations.push({
        invariant: "control-outside-bounds",
        surface: options.surface,
        target: describeUnit(unit),
        detail: `${describeUnit(unit)} extends ${escape.toFixed(1)}px outside its bar or the viewport`,
        measured: {
          ...prefixRect("unit", rect),
          ...prefixRect("bar", rootRect),
          viewportWidth,
        },
      });
    }
  }
  for (let i = 0; i < units.length; i += 1) {
    for (let j = i + 1; j < units.length; j += 1) {
      const a = units[i]!;
      const b = units[j]!;
      if (a.contains(b) || b.contains(a)) continue;
      checkedPairs += 1;
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      const overlapX = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
      const overlapY = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
      if (overlapX > tolerance && overlapY > tolerance) {
        violations.push({
          invariant: "control-overlap",
          surface: options.surface,
          target: `${describeUnit(a)} × ${describeUnit(b)}`,
          detail: `${describeUnit(a)} and ${describeUnit(b)} overlap by ${overlapX.toFixed(1)}×${overlapY.toFixed(1)}px`,
          measured: { ...prefixRect("a", ra), ...prefixRect("b", rb), overlapX, overlapY },
        });
      }
    }
  }
  return { violations, checkedUnits: units.length, checkedPairs };
}

/** A unit's element description plus its visible text, so sibling tabs differ. */
function describeUnit(unit: Element): string {
  const text = (unit.textContent ?? "").replace(/\s+/g, " ").trim();
  return text ? `${describeElement(unit)} "${text.slice(0, 32)}"` : describeElement(unit);
}

function prefixRect(prefix: string, rect: DOMRect): Record<string, number> {
  return {
    [`${prefix}Left`]: Number(rect.left.toFixed(2)),
    [`${prefix}Right`]: Number(rect.right.toFixed(2)),
    [`${prefix}Top`]: Number(rect.top.toFixed(2)),
    [`${prefix}Bottom`]: Number(rect.bottom.toFixed(2)),
  };
}

type PaintedTextRun = { node: Text; owner: Element; rect: DOMRect };

/**
 * Text runs the operator can actually see: one rect per line box, kept when
 * the run's own element is hit at its centre with nothing opaque painted
 * above it. A transparent sibling above it, such as another label drawn over
 * it, does not hide its glyphs, so both runs stay and the pair is compared.
 * Runs under an opaque overlay, outside the viewport or scrolled out of a
 * clipped lane (hit-testing respects the clip) drop out.
 */
function paintedTextRuns(root: Element, ignoreSelector?: string): PaintedTextRun[] {
  const runs: PaintedTextRun[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (!node.data.trim()) continue;
    const owner = node.parentElement;
    if (!owner || !isElementVisible(owner)) continue;
    if (ignoreSelector && owner.closest(ignoreSelector)) continue;
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      if (rect.width < 1 || rect.height < 1) continue;
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) continue;
      if (!paintedAt(owner, x, y)) continue;
      runs.push({ node, owner, rect });
    }
  }
  return runs;
}

/**
 * Walks the hit-test stack at a point from the top: reaching the owner's own
 * layer (itself, a descendant, or an ancestor when it takes no pointer
 * events) means its text is painted; an unrelated opaque element first means
 * it is covered.
 */
function paintedAt(owner: Element, x: number, y: number): boolean {
  for (const hit of document.elementsFromPoint(x, y)) {
    if (hit === owner || owner.contains(hit) || hit.contains(owner)) return true;
    if (occludes(hit)) return false;
  }
  return false;
}

/** Whether an element paints over what lies beneath it at a point. */
function occludes(element: Element): boolean {
  if (
    element instanceof HTMLImageElement
    || element instanceof HTMLCanvasElement
    || element instanceof HTMLVideoElement
  ) {
    return true;
  }
  const style = getComputedStyle(element);
  if (Number(style.opacity) < 0.5) return false;
  return style.backgroundImage !== "none" || colorAlpha(style.backgroundColor) >= 0.5;
}

/** The alpha of a computed color: rgb()/rgba() commas or the modern `/ alpha` form. */
function colorAlpha(color: string): number {
  if (color === "transparent") return 0;
  const slash = /\/\s*([\d.]+)(%?)\s*\)$/.exec(color);
  if (slash) return slash[2] ? Number(slash[1]) / 100 : Number(slash[1]);
  const rgba = /^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\s*\)$/.exec(color);
  return rgba ? Number(rgba[1]) : 1;
}

function describeRun(run: PaintedTextRun): string {
  return `${describeElement(run.owner)} "${run.node.data.replace(/\s+/g, " ").trim().slice(0, 32)}"`;
}

/** No two painted text runs draw over each other. */
export function checkNoTextOverlap(
  root: Element,
  options: { surface: string; tolerancePx?: number; ignoreSelector?: string },
): { violations: InvariantViolation[]; checkedRuns: number } {
  const tolerance = options.tolerancePx ?? 2;
  const runs = paintedTextRuns(root, options.ignoreSelector);
  const violations: InvariantViolation[] = [];
  for (let i = 0; i < runs.length; i += 1) {
    for (let j = i + 1; j < runs.length; j += 1) {
      const a = runs[i]!;
      const b = runs[j]!;
      if (a.node === b.node) continue;
      const overlapX = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
      const overlapY = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
      if (overlapX > tolerance && overlapY > tolerance) {
        violations.push({
          invariant: "text-overlap",
          surface: options.surface,
          target: `${describeRun(a)} × ${describeRun(b)}`,
          detail: `Text overlaps by ${overlapX.toFixed(1)}×${overlapY.toFixed(1)}px`,
          measured: { ...prefixRect("a", a.rect), ...prefixRect("b", b.rect), overlapX, overlapY },
        });
      }
    }
  }
  return { violations, checkedRuns: runs.length };
}

/**
 * Text cut off by a clipping ancestor must say so with an ellipsis. Scroll
 * lanes are exempt: the operator can scroll them (the overflow check owns
 * those).
 */
export function checkNoUnmarkedTextClipping(
  root: Element,
  options: { surface: string; tolerancePx?: number; ignoreSelector?: string },
): { violations: InvariantViolation[]; checkedRuns: number } {
  const tolerance = options.tolerancePx ?? 1;
  const violations: InvariantViolation[] = [];
  const range = document.createRange();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let checkedRuns = 0;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (!node.data.trim()) continue;
    const owner = node.parentElement;
    if (!owner || !isElementVisible(owner)) continue;
    if (options.ignoreSelector && owner.closest(options.ignoreSelector)) continue;
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()].filter((rect) => rect.width >= 1 && rect.height >= 1);
    if (!rects.length) continue;
    checkedRuns += 1;
    const left = Math.min(...rects.map((rect) => rect.left));
    const right = Math.max(...rects.map((rect) => rect.right));
    let marked = false;
    for (let el: Element | null = owner; el; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (style.textOverflow === "ellipsis") marked = true;
      if (style.overflowX === "auto" || style.overflowX === "scroll") break;
      if (style.overflowX === "hidden" || style.overflowX === "clip") {
        const box = el.getBoundingClientRect();
        // A 1px clipped box is the screen-reader-only pattern: never painted.
        if (box.width <= 1 && box.height <= 1) break;
        const clipLeft = box.left + el.clientLeft;
        const clipRight = clipLeft + el.clientWidth;
        const cut = Math.max(right - clipRight, clipLeft - left);
        if (cut > tolerance && !marked) {
          violations.push({
            invariant: "text-clipped",
            surface: options.surface,
            target: `${describeElement(owner)} "${node.data.replace(/\s+/g, " ").trim().slice(0, 32)}"`,
            detail: `${describeElement(el)} cuts ${cut.toFixed(1)}px of text without an ellipsis`,
            measured: { textLeft: left, textRight: right, clipLeft, clipRight, cut },
          });
        }
        break;
      }
      if (el === root) break;
    }
  }
  return { violations, checkedRuns };
}

/**
 * The surface's one primary action sits wholly inside the viewport and is
 * the topmost element where the operator would click it.
 */
export function checkPrimaryActionInViewport(
  primary: Element | null,
  options: { surface: string; target: string; tolerancePx?: number },
): InvariantViolation[] {
  if (!primary || !isElementVisible(primary)) {
    return [{
      invariant: "primary-action-viewport",
      surface: options.surface,
      target: options.target,
      detail: `Expected a visible primary action ${options.target}`,
    }];
  }
  const tolerance = options.tolerancePx ?? 0.5;
  const rect = primary.getBoundingClientRect();
  const violations: InvariantViolation[] = [];
  if (rect.left < -tolerance || rect.top < -tolerance
    || rect.right > window.innerWidth + tolerance || rect.bottom > window.innerHeight + tolerance) {
    violations.push({
      invariant: "primary-action-viewport",
      surface: options.surface,
      target: describeElement(primary),
      detail: `Primary action leaves the ${window.innerWidth}×${window.innerHeight} viewport`,
      measured: { ...prefixRect("primary", rect) },
    });
    return violations;
  }
  const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
  if (!hit || !primary.contains(hit)) {
    violations.push({
      invariant: "primary-action-viewport",
      surface: options.surface,
      target: describeElement(primary),
      detail: `Primary action is covered by ${describeElement(hit)}`,
      measured: { ...prefixRect("primary", rect) },
    });
  }
  return violations;
}

/**
 * Text keeps clear of the controls beside it.
 *
 * A painted text run and a control that share a row (or a column) must be at
 * least `minGap` apart along the other axis, so a status line never sits
 * flush under a button and a caption never butts against a field. Text inside
 * a control is the control's own label and is skipped; so are controls nested
 * in another matched control, which the outer box stands for. Pairs that share
 * neither a row nor a column are diagonal and cannot crowd each other.
 */
export function checkTextControlClearance(
  root: Element,
  options: { surface: string; minGap: number; controlSelector: string; tolerancePx?: number; ignoreSelector?: string },
): { violations: InvariantViolation[]; checkedPairs: number } {
  const tolerance = options.tolerancePx ?? 0.5;
  const controls = [...root.querySelectorAll(options.controlSelector)].filter((control) => {
    if (!isElementVisible(control)) return false;
    if (control.parentElement?.closest(options.controlSelector)) return false;
    const rect = control.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  });
  const runs = paintedTextRuns(root, options.ignoreSelector).filter((run) => !run.owner.closest(options.controlSelector));
  const violations: InvariantViolation[] = [];
  const reported = new Set<string>();
  let checkedPairs = 0;
  // A control scrolled partly out of a clipping lane only crowds what is
  // painted of it; its full box can reach under a sticky header it never meets.
  const boxes = controls.map((control) => ({ control, rect: clippedRect(control) }))
    .filter(({ rect }) => rect.width > 0 && rect.height > 0);
  for (const run of runs) {
    for (const { control, rect: c } of boxes) {
      const t = run.rect;
      const sharesColumn = Math.min(t.right, c.right) - Math.max(t.left, c.left) > 1;
      const sharesRow = Math.min(t.bottom, c.bottom) - Math.max(t.top, c.top) > 1;
      let gap: number;
      if (sharesColumn && !sharesRow) gap = Math.max(t.top - c.bottom, c.top - t.bottom);
      else if (sharesRow && !sharesColumn) gap = Math.max(t.left - c.right, c.left - t.right);
      else if (sharesRow && sharesColumn) gap = -1;
      else continue;
      checkedPairs += 1;
      if (gap >= options.minGap - tolerance) continue;
      const key = `${describeRun(run)}|${describeUnit(control)}`;
      if (reported.has(key)) continue;
      reported.add(key);
      violations.push({
        invariant: "text-control-clearance",
        surface: options.surface,
        target: `${describeRun(run)} ↔ ${describeUnit(control)}`,
        detail: gap < 0
          ? "Text is drawn over a control"
          : `Text sits ${gap.toFixed(1)}px from a control; expected at least ${options.minGap}px`,
        measured: { gap: Number(gap.toFixed(1)), minGap: options.minGap, ...prefixRect("text", t), ...prefixRect("control", c) },
      });
    }
  }
  return { violations, checkedPairs };
}

/** An element's box cut to every ancestor that clips its overflow. */
function clippedRect(element: Element): DOMRect {
  const rect = element.getBoundingClientRect();
  let { left, top, right, bottom } = rect;
  for (let node = element.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.overflowX === "visible" && style.overflowY === "visible") continue;
    const clip = node.getBoundingClientRect();
    left = Math.max(left, clip.left);
    top = Math.max(top, clip.top);
    right = Math.min(right, clip.right);
    bottom = Math.min(bottom, clip.bottom);
  }
  return new DOMRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
}
