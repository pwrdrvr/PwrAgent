type AnchorRect = { top: number; right: number; bottom: number; left: number };

/**
 * Native observer geometry and `getBoundingClientRect()` can differ by a few
 * floating-point units. This bound covers only that arithmetic noise; a
 * layout-unit move or resize remains many orders of magnitude larger.
 */
export function anchorCoordinateRoundoff(rect: AnchorRect): number {
  return Number.EPSILON * 8 * Math.max(
    1, Math.abs(rect.top), Math.abs(rect.right),
    Math.abs(rect.bottom), Math.abs(rect.left),
  );
}

/** Whether two anchor rectangles differ by no more than arithmetic noise. */
export function anchorRectsMatch(current: AnchorRect, remembered: AnchorRect): boolean {
  const roundoff = anchorCoordinateRoundoff(remembered);
  return Math.abs(current.top - remembered.top) <= roundoff
    && Math.abs(current.right - remembered.right) <= roundoff
    && Math.abs(current.bottom - remembered.bottom) <= roundoff
    && Math.abs(current.left - remembered.left) <= roundoff;
}

export type TooltipAnchorObserver = (() => void) & {
  /**
   * Move the watched anchor rectangle without tearing down `MutationObserver`
   * or `ResizeObserver`. Re-creates only `IntersectionObserver` once on the
   * next animation frame, so continuous scrolling neither rebuilds observers
   * nor reads layout metrics synchronously during scroll events.
   */
  updateBaseline: (nextBaseline: AnchorRect) => void;
};

/**
 * Observe the anchor's owned DOM path, not streaming siblings' subtrees.
 * IntersectionObserver supplies post-layout rectangles for movement caused by
 * sibling layout, stylesheets and transforms; ResizeObserver covers its size.
 * DOM invalidations coalesce into one cancellable geometry check per frame.
 *
 * With both native observers running, a change inside the anchor's own
 * subtree schedules no frame. It can only resize or move the anchor's box,
 * and those observers report both after layout. Without this, a live trigger
 * such as the context meter forced one layout per streamed token.
 */
export function observeTooltipAnchor(
  target: HTMLElement,
  baseline: AnchorRect,
  tooltip: () => HTMLElement | null,
  check: (rect?: DOMRectReadOnly) => void,
  onAncestorChange?: () => void,
): TooltipAnchorObserver {
  let disposed = false;
  let currentBaseline = baseline;
  let observedBaseline: AnchorRect | undefined;
  // ResizeObserver reports no box for an inline element, so its content could
  // shrink it unseen. Cache once at setup to avoid layout reads on re-observe.
  const isInline = getComputedStyle(target).display === "inline";
  // Set whenever both native observers are actively watching the anchor's box.
  let nativeGeometry = false;
  let frame: number | undefined;
  let reobserveFrame: number | undefined;
  const schedule = (): void => {
    if (disposed || frame !== undefined) return;
    if (!target.isConnected) {
      check();
      return;
    }
    frame = window.requestAnimationFrame(() => {
      frame = undefined;
      if (!disposed) check();
    });
  };
  let parents: HTMLElement[] = [];
  const mutations = new MutationObserver((records) => {
    if (disposed) return;
    if (!target.isConnected) {
      check();
      return;
    }
    // A keyed element may be reparented without moving on screen. Transfer
    // the subscriptions to its new ancestry even when its rectangle matches.
    const nextParents: HTMLElement[] = [];
    for (let parent = target.parentElement; parent; parent = parent.parentElement) nextParents.push(parent);
    const reparented = nextParents.length !== parents.length
      || nextParents.some((parent, index) => parent !== parents[index]);
    if (reparented) {
      observePath(nextParents);
      onAncestorChange?.();
    }
    const portal = tooltip();
    let ancestorChanged = false;
    let relevant = false;
    for (const record of records) {
      if (portal?.contains(record.target)) continue;
      if (!target.contains(record.target)) {
        ancestorChanged = true;
      }
      // Removal and reparenting were handled above. Ancestor records still
      // take the frame: they are rare, and a class there can restyle the path.
      if (relevant || (nativeGeometry && target.contains(record.target))) {
        if (relevant && ancestorChanged) break;
        continue;
      }
      if (record.type !== "childList" || !portal) {
        relevant = true;
      } else if ([...record.addedNodes, ...record.removedNodes].some((node) => node !== portal)) {
        relevant = true;
      }
      if (relevant && ancestorChanged) break;
    }
    if (ancestorChanged && !reparented) {
      onAncestorChange?.();
    }
    if (relevant) schedule();
  });
  const observePath = (nextParents: HTMLElement[]): void => {
    mutations.disconnect();
    mutations.observe(target, {
      attributes: true, characterData: true, childList: true, subtree: true,
    });
    parents = nextParents;
    for (const parent of parents) mutations.observe(parent, { attributes: true, childList: true });
  };
  for (let parent = target.parentElement; parent; parent = parent.parentElement) parents.push(parent);
  observePath(parents);
  // Native box sizes and viewport-edge subtraction can differ by roundoff.
  const coordinateRoundoff = anchorCoordinateRoundoff(baseline);
  let initialSize = true;
  const resize = typeof ResizeObserver === "undefined"
    ? undefined
    : new ResizeObserver((entries) => {
        // Every later notification is a real size change: the observer only
        // reports a box that differs from the one it last reported.
        if (!initialSize) {
          schedule();
          return;
        }
        // The native observer always sends an initial notification. The
        // rectangle measured on entry already covers an unchanged box; do not
        // turn that notification into a later, unrelated geometry read.
        initialSize = false;
        // The intersection observer's own initial notification compares the
        // box with the baseline in the baseline's coordinates. `borderBoxSize`
        // cannot: it is whole layout units (1/64 px), while
        // `getBoundingClientRect` on a 2x display lands on 1/128 px, so an
        // unchanged anchor 93.5390625px wide reports 93.53125px here.
        if (intersection) return;
        const size = entries.find((entry) => entry.target === target)?.borderBoxSize[0];
        if (size
          && Math.abs(size.inlineSize - (baseline.right - baseline.left)) <= coordinateRoundoff
          && Math.abs(size.blockSize - (baseline.bottom - baseline.top)) <= coordinateRoundoff) return;
        schedule();
      });
  resize?.observe(target);

  let intersection: IntersectionObserver | undefined;
  const startIntersectionObserver = (nextBaseline: AnchorRect): void => {
    intersection?.disconnect();
    intersection = undefined;
    observedBaseline = undefined;
    if (
      disposed
      || typeof IntersectionObserver === "undefined"
      || nextBaseline.right <= nextBaseline.left
      || nextBaseline.bottom <= nextBaseline.top
    ) {
      nativeGeometry = false;
      return;
    }
    const root = document.documentElement;
    // Tighten the viewport to the remembered anchor rectangle. Crossing any
    // edge changes the intersection even when the anchor's size is unchanged.
    const rootMargin = `${-nextBaseline.top}px ${nextBaseline.right - root.clientWidth}px ${nextBaseline.bottom - root.clientHeight}px ${-nextBaseline.left}px`;
    observedBaseline = nextBaseline;
    let initial = true;
    const observe = (threshold: number): void => {
      const thresholds = threshold === 1 ? [0, 1] : [0,
        Math.max(0, threshold - 0.000001),
        Math.min(1, threshold + 0.000001), 1];
      const observer = new IntersectionObserver((entries) => {
        if (disposed || intersection !== observer) return;
        // A busy main thread can batch several crossings into one delivery.
        // Only the newest describes where the anchor is now.
        const entry = entries.findLast((entry) => entry.target === target);
        if (!entry) return;
        // A live tooltip can remeasure its trigger after the browser sampled
        // this box. Until the new root margin takes effect, check the live
        // box so a queued sample cannot dismiss it or hide a real move.
        if (!anchorRectsMatch(nextBaseline, currentBaseline)) {
          check();
          return;
        }
        check(entry.boundingClientRect);
        // A clipped anchor can start below 100% intersection. Watch its actual
        // ratio as well so a further move still delivers a notification.
        if (initial) {
          initial = false;
          if (entry.intersectionRatio > 0 && entry.intersectionRatio < 1) {
            intersection?.disconnect();
            observe(entry.intersectionRatio);
          }
        }
      }, { rootMargin, threshold: thresholds });
      intersection = observer;
      observer.observe(target);
    };
    observe(1);
    nativeGeometry = resize !== undefined && intersection !== undefined && !isInline;
  };
  startIntersectionObserver(currentBaseline);

  const stop = (() => {
    disposed = true;
    mutations.disconnect();
    resize?.disconnect();
    intersection?.disconnect();
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    if (reobserveFrame !== undefined) window.cancelAnimationFrame(reobserveFrame);
  }) as TooltipAnchorObserver;
  stop.updateBaseline = (nextBaseline: AnchorRect): void => {
    if (disposed) return;
    currentBaseline = nextBaseline;
    // Keep the current IntersectionObserver attached until the next frame
    // replaces its rootMargin so same-frame relocations cannot slip through a
    // disconnected gap. Any callback already compares against the updated
    // baseline in the caller.
    if (reobserveFrame !== undefined) return;
    reobserveFrame = window.requestAnimationFrame(() => {
      reobserveFrame = undefined;
      if (!disposed && target.isConnected) {
        if (
          observedBaseline
          && currentBaseline.right > currentBaseline.left
          && currentBaseline.bottom > currentBaseline.top
          && anchorRectsMatch(currentBaseline, observedBaseline)
        ) {
          return;
        }
        startIntersectionObserver(currentBaseline);
      }
    });
  };
  return stop;
}
