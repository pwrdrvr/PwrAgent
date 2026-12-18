import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ExpandIcon, PinIcon } from "../../icons";
import {
  SCROLL_EDGE_TOLERANCE_PX,
  canOfferColumnPin,
  computeHorizontalScrollEdges,
  computePinnedFirstColumnState,
  computeStickyHeaderState,
  computeStickyHeaderTimelineState,
  type HorizontalScrollEdges,
  type PinFirstColumnRecommendation,
  type PinnedColumnState,
  type StickyHeaderState,
  type StickyHeaderTimelineState,
} from "./table-sticky-model";
import { TableCopyButton, type TableCopyOptions } from "./TableCopyButton";

export { computeHorizontalScrollEdges, type HorizontalScrollEdges };

export type TableStickyMode = "scroll-ancestor" | "native" | "none";

export type TableExpandContext = {
  pinnedFirstColumn: boolean;
  tableElement: HTMLTableElement | null;
};

type ObservedTable = {
  canPin: boolean;
  desiredPinned: boolean;
  scroller: HTMLDivElement;
  wrap: HTMLDivElement;
};

type ObservedEntryRecord = {
  lastInlineSize: number | undefined;
  table: ObservedTable;
};

let sharedResizeObserver: ResizeObserver | undefined;
const observedElements = new Map<Element, ObservedEntryRecord>();

function entryInlineSize(entry: ResizeObserverEntry): number | undefined {
  const box = Array.isArray(entry.borderBoxSize)
    ? entry.borderBoxSize[0]
    : entry.borderBoxSize;
  if (box && typeof box.inlineSize === "number" && Number.isFinite(box.inlineSize)) {
    return box.inlineSize;
  }
  const rectWidth = entry.contentRect?.width;
  return typeof rectWidth === "number" && Number.isFinite(rectWidth)
    ? rectWidth
    : undefined;
}

function measureFirstHeaderCellWidth(scroller: HTMLDivElement): number {
  const table = scroller.firstElementChild;
  if (!(table instanceof HTMLTableElement)) {
    return 0;
  }
  const firstCell = table.tHead?.rows[0]?.cells[0] ?? table.rows[0]?.cells[0];
  return firstCell ? firstCell.offsetWidth : 0;
}

function flushTableEdgeUpdates(tables: Iterable<ObservedTable>): void {
  // Two-phase read-then-write avoids O(K^2) interleaved forced layouts when
  // multiple tables resize in a single ResizeObserver batch.
  const updates: Array<{
    canPinCol: boolean;
    canScrollX: boolean;
    edges: HorizontalScrollEdges;
    pinned: PinnedColumnState;
    wrap: HTMLDivElement;
  }> = [];
  for (const table of tables) {
    const clientWidth = table.scroller.clientWidth;
    const scrollLeft = table.scroller.scrollLeft;
    const scrollWidth = table.scroller.scrollWidth;
    // Avoid `getComputedStyle` on every scroll/resize frame when the wrapper
    // already carries an explicit resolved direction (`"ltr"` or `"rtl"`).
    const explicitDir = table.wrap.dir;
    const direction = explicitDir === "rtl"
      ? "rtl"
      : explicitDir === "ltr"
        ? "ltr"
        : window.getComputedStyle(table.scroller).direction === "rtl"
          ? "rtl"
          : "ltr";
    const edges = computeHorizontalScrollEdges({
      clientWidth,
      direction,
      scrollLeft,
      scrollWidth,
    });
    const canScrollX = Number.isFinite(clientWidth)
      && Number.isFinite(scrollWidth)
      && scrollWidth - clientWidth > 1;
    const firstColumnWidth = table.canPin && canScrollX
      ? measureFirstHeaderCellWidth(table.scroller)
      : 0;
    const eligiblePinState = computePinnedFirstColumnState({
      clientWidth,
      desiredPinned: true,
      direction,
      eligible: table.canPin,
      firstColumnWidth,
      scrollLeft,
      scrollWidth,
    });
    const canPinCol = eligiblePinState.active;
    const pinned: PinnedColumnState = canPinCol && table.desiredPinned
      ? eligiblePinState
      : { active: false, pinnedWidthPx: 0, scrolledUnder: false };
    updates.push({
      canPinCol,
      canScrollX,
      edges,
      pinned,
      wrap: table.wrap,
    });
  }
  for (const { canPinCol, canScrollX, edges, pinned, wrap } of updates) {
    applyBooleanAttribute(wrap, "data-scroll-left", edges.left);
    applyBooleanAttribute(wrap, "data-scroll-right", edges.right);
    applyBooleanAttribute(wrap, "data-can-scroll-x", canScrollX);
    applyBooleanAttribute(wrap, "data-can-pin-col", canPinCol);
    applyBooleanAttribute(wrap, "data-pinned-col-active", pinned.active);
    applyBooleanAttribute(wrap, "data-pinned-col-scrolled", pinned.scrolledUnder);
  }
}

function observeTableElement(element: Element, table: ObservedTable): () => void {
  if (typeof ResizeObserver === "undefined") {
    return () => {};
  }
  if (!sharedResizeObserver) {
    sharedResizeObserver = new ResizeObserver((entries) => {
      const dirty = new Set<ObservedTable>();
      for (const entry of entries) {
        const record = observedElements.get(entry.target);
        if (!record) {
          continue;
        }
        const inlineSize = entryInlineSize(entry);
        // Streaming row appends grow table height without changing width; skip
        // layout reads when inlineSize is unchanged.
        if (inlineSize !== undefined && inlineSize === record.lastInlineSize) {
          continue;
        }
        record.lastInlineSize = inlineSize;
        dirty.add(record.table);
      }
      if (dirty.size > 0) {
        flushTableEdgeUpdates(dirty);
      }
    });
  }
  observedElements.set(element, { lastInlineSize: undefined, table });
  sharedResizeObserver.observe(element);
  return () => {
    observedElements.delete(element);
    sharedResizeObserver?.unobserve(element);
    if (observedElements.size === 0) {
      sharedResizeObserver?.disconnect();
      sharedResizeObserver = undefined;
    }
  };
}

function applyBooleanAttribute(
  element: HTMLElement,
  name: string,
  visible: boolean,
): void {
  if (visible) {
    if (element.getAttribute(name) !== "true") {
      element.setAttribute(name, "true");
    }
  } else if (element.hasAttribute(name)) {
    element.removeAttribute(name);
  }
}

// ---------------------------------------------------------------------------
// Shared vertical-scroll-ancestor sticky header coordinator
// ---------------------------------------------------------------------------
// A horizontal scroll container (`overflow-x: auto`) also computes `overflow-y`
// to `auto`, which traps CSS `position: sticky; top: 0` inside the horizontal
// wrapper rather than sticking to the outer transcript or document scroller.
//
// In Chromium (when `animation-timeline: view()` is supported), the wrapper
// outside `.thread-markdown__table-scroll` declares a block `view-timeline`
// against the outer vertical scroller, and CSS drives `translateY(...)` on the
// compositor thread with zero per-scroll transform writes. ResizeObserver and
// IntersectionObserver keep `--table-sticky-start-offset`, `--table-sticky-max-y`,
// and `--table-sticky-top-inset` current for visible tables, while the passive
// scroll listener only toggles `data-sticky-header` for elevation shadow state.
// Engines without `view-timeline` (such as jsdom) fall back to JS `--table-sticky-y`.

type StickyRegistration = {
  cachedHeaderHeight: number | undefined;
  cachedTopInset: number | undefined;
  mayHaveStickyInset: boolean;
  scroller: HTMLDivElement;
  timelineActive: boolean;
  wrap: HTMLDivElement;
};

type ScrollAncestorCoordinator = {
  allTables: Set<StickyRegistration>;
  ensureContentRootObserved: () => void;
  intersectionObserver?: IntersectionObserver;
  resizeObserver?: ResizeObserver;
  scrollAncestor: HTMLElement;
  syncGeometry: (
    targetSubset?: Iterable<StickyRegistration>,
    exitedWraps?: ReadonlyArray<HTMLDivElement>,
  ) => void;
  teardown: () => void;
  unobserveWrap: (wrap: HTMLDivElement) => void;
  visibleTables: Set<StickyRegistration>;
  wrapToRegistration: Map<Element, StickyRegistration>;
};

const scrollAncestorCoordinators = new WeakMap<
  HTMLElement,
  ScrollAncestorCoordinator
>();

// Matches `--transcript-pin-step: 28px` in app.css for expanded pinned
// work-phase/activity headers inside `.transcript-list__items`.
const TRANSCRIPT_PIN_STEP_PX = 28;

const STICKY_INSET_ANCESTOR_SELECTOR =
  ".transcript-work-phase-group, .transcript-activity:not(.transcript-activity--warning), .transcript-activity__detail";

const INACTIVE_STICKY_TIMELINE_STATE: StickyHeaderTimelineState = {
  active: false,
  maxOffsetY: 0,
  startOffsetY: 0,
  topInset: 0,
};

function supportsScrollDrivenStickyTimeline(): boolean {
  return (
    typeof CSS !== "undefined"
    && typeof CSS.supports === "function"
    && CSS.supports("animation-timeline", "view()")
    && CSS.supports("view-timeline-name", "--table-sticky-y")
    && CSS.supports("animation-range", "exit-crossing 0px exit-crossing 1px")
  );
}

function setCssCustomProperty(
  element: HTMLElement,
  name: string,
  value: string | null,
): void {
  if (value === null) {
    if (element.style.getPropertyValue(name)) {
      element.style.removeProperty(name);
    }
    return;
  }
  if (element.style.getPropertyValue(name) !== value) {
    element.style.setProperty(name, value);
  }
}

function findVerticalScrollAncestor(element: HTMLElement): HTMLElement | null {
  let current = element.parentElement;
  while (current && current !== document.body && current !== document.documentElement) {
    const style = window.getComputedStyle(current);
    const overflowY = style.overflowY;
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

function measureStickyAncestorInset(
  wrap: HTMLElement,
  scrollAncestor: HTMLElement,
): number {
  if (!scrollAncestor.classList.contains("transcript-list__items")) {
    return 0;
  }
  let inset = 0;
  let current = wrap.parentElement;
  while (current && current !== scrollAncestor) {
    if (current.getAttribute("data-expanded") === "true") {
      if (
        current.classList.contains("transcript-work-phase-group")
        || (
          current.classList.contains("transcript-activity")
          && !current.classList.contains("transcript-activity--warning")
        )
        // A warning activity keeps its detail rows in flow (app.css sets them
        // `position: static`), so they pin nothing.
        || (
          current.classList.contains("transcript-activity__detail")
          && !current.closest(".transcript-activity--warning")
        )
      ) {
        inset += TRANSCRIPT_PIN_STEP_PX;
      }
    }
    current = current.parentElement;
  }
  if (inset > 0) {
    // The pinned headers stick at the scroller's content edge, below its top
    // padding, while this inset is measured from the scrollport's top edge.
    // Without the padding the table header pinned that far up inside the
    // innermost pinned header, which covered its top.
    inset += Number.parseFloat(window.getComputedStyle(scrollAncestor).paddingTop) || 0;
  }
  return inset;
}

function applyStickyTimelineState(
  wrap: HTMLDivElement,
  state: StickyHeaderTimelineState,
): void {
  if (state.active) {
    setCssCustomProperty(wrap, "--table-sticky-start-offset", `${state.startOffsetY}px`);
    setCssCustomProperty(wrap, "--table-sticky-max-y", `${state.maxOffsetY}px`);
    setCssCustomProperty(wrap, "--table-sticky-top-inset", `${state.topInset}px`);
    // Enable the CSS animation only after its non-zero range custom properties
    // are set so Blink composites it immediately without an unsupported-timing frame.
    applyBooleanAttribute(wrap, "data-sticky-timeline", true);
  } else {
    applyBooleanAttribute(wrap, "data-sticky-timeline", false);
    setCssCustomProperty(wrap, "--table-sticky-start-offset", null);
    setCssCustomProperty(wrap, "--table-sticky-max-y", null);
    setCssCustomProperty(wrap, "--table-sticky-top-inset", null);
  }
}

function applyStickyHeaderState(
  wrap: HTMLDivElement,
  state: StickyHeaderState,
): void {
  applyBooleanAttribute(wrap, "data-sticky-header", state.active);
  setCssCustomProperty(
    wrap,
    "--table-sticky-y",
    state.active ? `${state.offsetY}px` : null,
  );
}

function clearStickyHeader(wrap: HTMLDivElement): void {
  applyStickyHeaderState(wrap, { active: false, offsetY: 0 });
  applyStickyTimelineState(wrap, INACTIVE_STICKY_TIMELINE_STATE);
}

function getOrCreateScrollAncestorCoordinator(
  scrollAncestor: HTMLElement,
): ScrollAncestorCoordinator {
  const existing = scrollAncestorCoordinators.get(scrollAncestor);
  if (existing) {
    return existing;
  }

  const useViewTimeline = supportsScrollDrivenStickyTimeline();
  const allTables = new Set<StickyRegistration>();
  const visibleTables = new Set<StickyRegistration>();
  const wrapToRegistration = new Map<Element, StickyRegistration>();
  let lastKnownCanScrollY: boolean | undefined;

  const measureViewport = (): {
    bottom: number;
    canScrollY: boolean;
    height: number;
    top: number;
  } => {
    const ancestorRect = scrollAncestor.getBoundingClientRect();
    const clientTop = scrollAncestor.clientTop || 0;
    const top = ancestorRect.top + clientTop;
    const clientHeight = scrollAncestor.clientHeight;
    const height = clientHeight > 0
      ? clientHeight
      : ancestorRect.bottom - top;
    // In non-scrollable containers (short transcripts or non-overflowing
    // blockquotes), avoid arming `view-timeline` animations so Blink neither
    // allocates idle GPU layers nor logs inactive-timeline composite failures.
    const canScrollY =
      clientHeight <= 0
      || scrollAncestor.scrollHeight - clientHeight > SCROLL_EDGE_TOLERANCE_PX;
    return {
      bottom: top + height,
      canScrollY,
      height,
      top,
    };
  };

  const resolveTargets = (): Set<StickyRegistration> =>
    visibleTables.size > 0
      ? visibleTables
      : typeof IntersectionObserver === "undefined"
        ? allTables
        : visibleTables;

  const syncGeometry = (
    targetSubset?: Iterable<StickyRegistration>,
    exitedWraps?: ReadonlyArray<HTMLDivElement>,
  ): void => {
    const initialTargets = targetSubset ? Array.from(targetSubset) : Array.from(resolveTargets());
    if (initialTargets.length === 0) {
      if (exitedWraps) {
        for (const wrap of exitedWraps) {
          clearStickyHeader(wrap);
        }
      }
      return;
    }

    // Phase 1: batch all DOM geometry reads together (no interleaved writes).
    const viewport = measureViewport();
    // If vertical scrollability flipped during a subset sync (for example a
    // second table entering or resizing made a short container scrollable, or
    // shrinking one table made it non-scrollable), widen to all visible tables
    // so previously visible tables are never stranded with stale timeline state.
    let targets = initialTargets;
    if (
      targetSubset
      && lastKnownCanScrollY !== undefined
      && lastKnownCanScrollY !== viewport.canScrollY
    ) {
      const widened = new Set<StickyRegistration>(resolveTargets());
      for (const registration of initialTargets) {
        widened.add(registration);
      }
      targets = Array.from(widened);
    }
    lastKnownCanScrollY = viewport.canScrollY;
    const pending: Array<{
      state: StickyHeaderState;
      timeline?: StickyHeaderTimelineState;
      wrap: HTMLDivElement;
    }> = [];
    for (const registration of targets) {
      const table = registration.scroller.firstElementChild;
      if (!(table instanceof HTMLTableElement) || !table.tHead) {
        registration.cachedHeaderHeight = undefined;
        registration.cachedTopInset = undefined;
        registration.timelineActive = false;
        pending.push({
          state: { active: false, offsetY: 0 },
          timeline: useViewTimeline ? INACTIVE_STICKY_TIMELINE_STATE : undefined,
          wrap: registration.wrap,
        });
        continue;
      }
      const tableRect = table.getBoundingClientRect();
      const headRect = table.tHead.getBoundingClientRect();
      const stickyTopInset = registration.mayHaveStickyInset
        ? measureStickyAncestorInset(registration.wrap, scrollAncestor)
        : 0;
      const state = computeStickyHeaderState({
        headerHeight: headRect.height,
        stickyTopInset,
        tableBottom: tableRect.bottom,
        tableTop: tableRect.top,
        viewportBottom: viewport.bottom,
        viewportTop: viewport.top,
      });
      if (useViewTimeline) {
        const wrapRect = registration.wrap.getBoundingClientRect();
        const timeline = computeStickyHeaderTimelineState({
          canScrollY: viewport.canScrollY,
          headerHeight: headRect.height,
          stickyTopInset,
          tableHeight: tableRect.height,
          tableStartOffset: tableRect.top - wrapRect.top,
          viewportHeight: viewport.height,
        });
        registration.cachedHeaderHeight = headRect.height;
        registration.cachedTopInset = stickyTopInset;
        registration.timelineActive = timeline.active;
        pending.push({ state, timeline, wrap: registration.wrap });
      } else {
        pending.push({ state, wrap: registration.wrap });
      }
    }

    // Phase 2: apply exited clears and changed attributes/CSS variables only.
    if (exitedWraps) {
      for (const wrap of exitedWraps) {
        clearStickyHeader(wrap);
      }
    }
    for (const { state, timeline, wrap } of pending) {
      if (useViewTimeline) {
        const activeTimeline = timeline ?? INACTIVE_STICKY_TIMELINE_STATE;
        applyStickyTimelineState(wrap, activeTimeline);
        applyBooleanAttribute(wrap, "data-sticky-header", activeTimeline.active && state.active);
        setCssCustomProperty(wrap, "--table-sticky-y", null);
      } else {
        applyStickyHeaderState(wrap, state);
      }
    }
  };

  const syncScrollShadow = (
    targetSubset?: Iterable<StickyRegistration>,
    preMeasuredViewport?: { bottom: number; canScrollY: boolean; height: number; top: number },
    forceFullGeometry?: ReadonlySet<StickyRegistration>,
  ): void => {
    const targets = targetSubset ? Array.from(targetSubset) : Array.from(resolveTargets());
    if (targets.length === 0) {
      return;
    }

    // Phase 1: read-only visibility & active-shadow check. The compositor
    // `view-timeline` handles `translateY(...)`; steady-state scroll reads only
    // `table.getBoundingClientRect()` using cached header height and inset.
    const viewport = preMeasuredViewport ?? measureViewport();
    if (
      lastKnownCanScrollY !== undefined
      && lastKnownCanScrollY !== viewport.canScrollY
    ) {
      syncGeometry();
      return;
    }
    lastKnownCanScrollY = viewport.canScrollY;

    const pending: Array<{
      active: boolean;
      clearAll?: boolean;
      timeline?: StickyHeaderTimelineState;
      wrap: HTMLDivElement;
    }> = [];
    for (const registration of targets) {
      const table = registration.scroller.firstElementChild;
      if (!(table instanceof HTMLTableElement) || !table.tHead) {
        registration.cachedHeaderHeight = undefined;
        registration.cachedTopInset = undefined;
        registration.timelineActive = false;
        pending.push({ active: false, clearAll: true, wrap: registration.wrap });
        continue;
      }
      const tableRect = table.getBoundingClientRect();
      const stickyTopInset = registration.mayHaveStickyInset
        ? measureStickyAncestorInset(registration.wrap, scrollAncestor)
        : 0;
      const insetChanged =
        registration.cachedTopInset !== undefined
        && registration.cachedTopInset !== stickyTopInset;
      const needsFullGeometry =
        Boolean(forceFullGeometry?.has(registration))
        || registration.cachedHeaderHeight === undefined
        || registration.cachedTopInset === undefined
        || insetChanged;

      let headerHeight = registration.cachedHeaderHeight;
      let timeline: StickyHeaderTimelineState | undefined;
      if (needsFullGeometry || headerHeight === undefined) {
        const headRect = table.tHead.getBoundingClientRect();
        const wrapRect = registration.wrap.getBoundingClientRect();
        headerHeight = headRect.height;
        timeline = computeStickyHeaderTimelineState({
          canScrollY: viewport.canScrollY,
          headerHeight,
          stickyTopInset,
          tableHeight: tableRect.height,
          tableStartOffset: tableRect.top - wrapRect.top,
          viewportHeight: viewport.height,
        });
        registration.cachedHeaderHeight = headerHeight;
        registration.cachedTopInset = stickyTopInset;
        registration.timelineActive = timeline.active;
      }
      const state = registration.timelineActive
        ? computeStickyHeaderState({
            headerHeight,
            stickyTopInset,
            tableBottom: tableRect.bottom,
            tableTop: tableRect.top,
            viewportBottom: viewport.bottom,
            viewportTop: viewport.top,
          })
        : { active: false, offsetY: 0 };
      pending.push({
        active: registration.timelineActive && state.active,
        timeline,
        wrap: registration.wrap,
      });
    }

    // Phase 2: apply only boundary attribute flips (no `--table-sticky-y` writes).
    for (const { active, clearAll, timeline, wrap } of pending) {
      if (clearAll) {
        clearStickyHeader(wrap);
        continue;
      }
      if (timeline) {
        applyStickyTimelineState(wrap, timeline);
      }
      applyBooleanAttribute(wrap, "data-sticky-header", active);
    }
  };

  const syncOnScroll = (): void => {
    if (!useViewTimeline) {
      syncGeometry();
      return;
    }
    syncScrollShadow();
  };

  let intersectionObserver: IntersectionObserver | undefined;
  if (typeof IntersectionObserver !== "undefined") {
    intersectionObserver = new IntersectionObserver(
      (entries) => {
        // Fold multiple chronological entries for the same table in one batch
        // so `[exit, enter]` does not destroy and recreate its animation.
        const latestState = new Map<StickyRegistration, boolean>();
        for (const entry of entries) {
          const registration = wrapToRegistration.get(entry.target);
          if (!registration) {
            continue;
          }
          latestState.set(registration, entry.isIntersecting);
        }

        const entered: StickyRegistration[] = [];
        const exitedWraps: HTMLDivElement[] = [];
        for (const [registration, isIntersecting] of latestState) {
          if (isIntersecting) {
            visibleTables.add(registration);
            entered.push(registration);
          } else {
            visibleTables.delete(registration);
            registration.cachedHeaderHeight = undefined;
            registration.cachedTopInset = undefined;
            registration.timelineActive = false;
            exitedWraps.push(registration.wrap);
          }
        }
        // Pass both entered reads and exited writes to one read-then-write
        // pass so exiting clears never trigger interleaved W->R layout thrash.
        syncGeometry(entered, exitedWraps);
      },
      { root: scrollAncestor, rootMargin: "120px 0px" },
    );
  }

  let resizeObserver: ResizeObserver | undefined;
  let observedContentRoot: Element | null = null;
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver((entries) => {
      if (!useViewTimeline) {
        syncGeometry();
        return;
      }

      let viewportResized = false;
      let contentRootResized = false;
      const resizedVisible = new Set<StickyRegistration>();
      for (const entry of entries) {
        if (entry.target === scrollAncestor) {
          viewportResized = true;
          continue;
        }
        if (entry.target === observedContentRoot) {
          contentRootResized = true;
        }
        // Check table registration independently of observedContentRoot so a
        // table wrap that is also scrollAncestor.firstElementChild still gets
        // full timeline geometry updates on resize.
        const registration = wrapToRegistration.get(entry.target);
        if (registration && visibleTables.has(registration)) {
          resizedVisible.add(registration);
        }
      }

      if (viewportResized) {
        syncGeometry();
        return;
      }

      if (contentRootResized) {
        const targets = resolveTargets();
        if (targets.size === 0) {
          return;
        }
        const viewport = measureViewport();
        if (lastKnownCanScrollY !== viewport.canScrollY) {
          syncGeometry();
          return;
        }
        // Single read-then-write pass: tables that resized themselves (or whose
        // disclosure inset changed) re-measure timeline geometry, while ordinary
        // unchanged tables only check whether shifted content crossed the top.
        syncScrollShadow(targets, viewport, resizedVisible);
        return;
      }

      if (resizedVisible.size > 0) {
        syncGeometry(resizedVisible);
      }
    });
    resizeObserver.observe(scrollAncestor);
    // Also observe the scroll ancestor's content container (e.g.
    // `.transcript-list__content`) so expanding/collapsing work phases or
    // streaming content above a visible table re-syncs sticky state
    // even when `scrollAncestor`'s own box and `scrollTop` do not change.
    const firstChild = scrollAncestor.firstElementChild;
    if (firstChild && firstChild !== scrollAncestor) {
      observedContentRoot = firstChild;
      resizeObserver.observe(firstChild);
    }
  }

  scrollAncestor.addEventListener("scroll", syncOnScroll, { passive: true });

  const teardown = (): void => {
    scrollAncestor.removeEventListener("scroll", syncOnScroll);
    intersectionObserver?.disconnect();
    resizeObserver?.disconnect();
    observedContentRoot = null;
    scrollAncestorCoordinators.delete(scrollAncestor);
  };

  const ensureContentRootObserved = (): void => {
    if (!resizeObserver) {
      return;
    }
    const firstChild = scrollAncestor.firstElementChild;
    if (firstChild === observedContentRoot) {
      return;
    }
    if (observedContentRoot && !wrapToRegistration.has(observedContentRoot)) {
      resizeObserver.unobserve(observedContentRoot);
    }
    observedContentRoot = firstChild && firstChild !== scrollAncestor ? firstChild : null;
    if (observedContentRoot) {
      resizeObserver.observe(observedContentRoot);
    }
  };

  const unobserveWrap = (wrap: HTMLDivElement): void => {
    if (wrap !== observedContentRoot) {
      resizeObserver?.unobserve(wrap);
    }
  };

  const coordinator: ScrollAncestorCoordinator = {
    allTables,
    ensureContentRootObserved,
    intersectionObserver,
    resizeObserver,
    scrollAncestor,
    syncGeometry,
    teardown,
    unobserveWrap,
    visibleTables,
    wrapToRegistration,
  };
  scrollAncestorCoordinators.set(scrollAncestor, coordinator);
  return coordinator;
}

function registerStickyTable(
  wrap: HTMLDivElement,
  scroller: HTMLDivElement,
): () => void {
  const scrollAncestor = findVerticalScrollAncestor(wrap);
  if (!scrollAncestor) {
    clearStickyHeader(wrap);
    return () => {};
  }

  const coordinator = getOrCreateScrollAncestorCoordinator(scrollAncestor);
  const mayHaveStickyInset = Boolean(
    scrollAncestor.classList.contains("transcript-list__items")
    && wrap.closest(STICKY_INSET_ANCESTOR_SELECTOR),
  );
  const registration: StickyRegistration = {
    cachedHeaderHeight: undefined,
    cachedTopInset: undefined,
    mayHaveStickyInset,
    scroller,
    timelineActive: false,
    wrap,
  };
  coordinator.allTables.add(registration);
  coordinator.wrapToRegistration.set(wrap, registration);
  coordinator.ensureContentRootObserved();
  coordinator.resizeObserver?.observe(wrap);
  if (coordinator.intersectionObserver) {
    coordinator.intersectionObserver.observe(wrap);
  } else {
    coordinator.visibleTables.add(registration);
    coordinator.syncGeometry([registration]);
  }

  return () => {
    clearStickyHeader(wrap);
    coordinator.allTables.delete(registration);
    coordinator.visibleTables.delete(registration);
    coordinator.wrapToRegistration.delete(wrap);
    coordinator.intersectionObserver?.unobserve(wrap);
    if (coordinator.allTables.size === 0) {
      coordinator.teardown();
    } else {
      coordinator.unobserveWrap(wrap);
      coordinator.ensureContentRootObserved();
    }
  };
}

export function TableScrollContainer(props: {
  ariaLabel?: string;
  children: ReactNode;
  className?: string;
  copy?: TableCopyOptions;
  dir?: "ltr" | "rtl" | "auto";
  onExpand?: (context: TableExpandContext) => void;
  onPinnedFirstColumnChange?: (pinned: boolean) => void;
  pinRecommendation?: PinFirstColumnRecommendation;
  pinnedFirstColumn?: boolean;
  role?: string;
  showToolbar?: boolean;
  stickyHeader?: TableStickyMode;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinRecommendation = props.pinRecommendation ?? "none";
  const canPin = canOfferColumnPin(pinRecommendation);
  const stickyMode: TableStickyMode = props.stickyHeader ?? "scroll-ancestor";

  const [uncontrolledPinOverride, setUncontrolledPinOverride] = useState<
    boolean | undefined
  >(undefined);
  const desiredPinned = props.pinnedFirstColumn !== undefined
    ? props.pinnedFirstColumn
    : uncontrolledPinOverride !== undefined
      ? uncontrolledPinOverride
      : pinRecommendation === "auto";

  const observedRef = useRef<ObservedTable | undefined>(undefined);

  const syncScrollEdges = useCallback(() => {
    const observed = observedRef.current;
    if (observed) {
      flushTableEdgeUpdates([observed]);
      return;
    }
    const wrap = wrapRef.current;
    const scroller = scrollRef.current;
    if (!wrap || !scroller) {
      return;
    }
    flushTableEdgeUpdates([{ canPin, desiredPinned, scroller, wrap }]);
  }, [canPin, desiredPinned]);

  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    const scroller = scrollRef.current;
    if (!wrap || !scroller) {
      return;
    }
    const observed: ObservedTable = { canPin, desiredPinned, scroller, wrap };
    observedRef.current = observed;
    flushTableEdgeUpdates([observed]);
    const cleanups = [observeTableElement(scroller, observed)];
    const table = scroller.firstElementChild;
    if (table) {
      cleanups.push(observeTableElement(table, observed));
    }
    return () => {
      observedRef.current = undefined;
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
    // Keep observer subscriptions bound to the mounted DOM nodes; pin-state
    // toggles update the existing record in the effect below without recreating
    // ResizeObserver subscriptions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => {
    const observed = observedRef.current;
    if (!observed) {
      return;
    }
    observed.canPin = canPin;
    observed.desiredPinned = desiredPinned;
    flushTableEdgeUpdates([observed]);
  }, [canPin, desiredPinned, props.dir]);

  useEffect(() => {
    const wrap = wrapRef.current;
    const scroller = scrollRef.current;
    if (!wrap || !scroller || stickyMode !== "scroll-ancestor") {
      if (wrap) {
        clearStickyHeader(wrap);
      }
      return undefined;
    }
    return registerStickyTable(wrap, scroller);
  }, [stickyMode]);

  const togglePin = useCallback(() => {
    const nextPinned = !desiredPinned;
    if (props.pinnedFirstColumn === undefined) {
      setUncontrolledPinOverride(nextPinned);
    }
    props.onPinnedFirstColumnChange?.(nextPinned);
  }, [desiredPinned, props.onPinnedFirstColumnChange, props.pinnedFirstColumn]);

  const getTableElement = useCallback((): HTMLTableElement | null => {
    const table = scrollRef.current?.firstElementChild;
    return table instanceof HTMLTableElement ? table : null;
  }, []);

  const handleExpand = useCallback(() => {
    if (!props.onExpand) {
      return;
    }
    props.onExpand({
      pinnedFirstColumn: desiredPinned,
      tableElement: getTableElement(),
    });
  }, [desiredPinned, getTableElement, props.onExpand]);

  const showToolbar =
    props.showToolbar !== false
    && (canPin || Boolean(props.onExpand) || Boolean(props.copy));

  // The toolbar is a row above the table, not a layer over it, so it never
  // covers the last column's header. The frame holds both; the wrap keeps
  // the scroll-edge fades and pinned-column state to the table itself. A
  // caller's class goes on the frame, so its margins inset the toolbar too.
  return (
    <div
      className={["thread-markdown__table-frame", props.className]
        .filter(Boolean)
        .join(" ")}
      dir={props.dir}
    >
      {showToolbar ? (
        <div className="thread-markdown__table-actions">
          {canPin ? (
            <button
              type="button"
              className="thread-markdown__table-action thread-markdown__table-action--pin tooltip-target"
              aria-label={desiredPinned ? "Unpin first column" : "Pin first column"}
              aria-pressed={desiredPinned}
              data-tooltip={desiredPinned ? "Unpin first column" : "Pin first column"}
              onClick={togglePin}
            >
              <PinIcon size={13} aria-hidden="true" />
            </button>
          ) : null}
          {props.copy ? (
            <TableCopyButton
              desktopApi={props.copy.desktopApi}
              getTable={getTableElement}
              resolveMarkdown={props.copy.resolveMarkdown}
            />
          ) : null}
          {props.onExpand ? (
            <button
              type="button"
              className="thread-markdown__table-action thread-markdown__table-action--expand tooltip-target"
              aria-label="Open table viewer"
              data-tooltip="Open table viewer"
              onClick={handleExpand}
            >
              <ExpandIcon size={13} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}
      <div
        ref={wrapRef}
        className={[
          "thread-markdown__table-wrap",
          stickyMode === "native" ? "thread-markdown__table-wrap--native-sticky" : undefined,
        ]
          .filter(Boolean)
          .join(" ")}
        data-sticky-mode={stickyMode}
        dir={props.dir}
      >
        <div
          ref={scrollRef}
          className="thread-markdown__table-scroll"
          role={props.role}
          aria-label={props.ariaLabel}
          tabIndex={0}
          onScroll={syncScrollEdges}
        >
          {props.children}
        </div>
      </div>
    </div>
  );
}
