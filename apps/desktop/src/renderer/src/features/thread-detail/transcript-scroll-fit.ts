import { useLayoutEffect, type RefObject } from "react";

/** The transcript's scroll container, as `TranscriptList` renders it. */
export const TRANSCRIPT_SCROLLER_SELECTOR = ".transcript-list__items";

/** The custom property a fitted body reads its height limit from. */
export const TRANSCRIPT_SCROLLPORT_HEIGHT_PROPERTY = "--transcript-scrollport-height";

/**
 * Publishes the transcript scrollport's height on one expanded body, so its
 * stylesheet rule can keep the whole body inside the viewport.
 *
 * A body taller than the scrollport that also scrolls inside itself needs two
 * scrolls to read: the transcript's to reach its lower half, its own to move
 * the text. Capped to the scrollport it needs one. The value is written on the
 * body, not the scroller, so a resize restyles the open bodies and not every
 * element of a long transcript. Outside a transcript nothing is written and
 * the rule's viewport-unit fallback applies.
 */
type ScrollerHeightState = {
  observer: ResizeObserver | undefined;
  elements: Set<HTMLElement>;
  height: number;
  lastBorderBlockSize: number | undefined;
};

const scrollerHeightStates = new WeakMap<HTMLElement, ScrollerHeightState>();

function applyScrollportHeight(element: HTMLElement, height: number): void {
  if (height <= 0) return;
  const value = `${height}px`;
  if (element.style.getPropertyValue(TRANSCRIPT_SCROLLPORT_HEIGHT_PROPERTY) !== value) {
    element.style.setProperty(TRANSCRIPT_SCROLLPORT_HEIGHT_PROPERTY, value);
  }
}

export function useTranscriptScrollportHeight(
  ref: RefObject<HTMLElement | null>,
  /** Changes when the element `ref` names mounts later than its component. */
  mounted: boolean = true,
): void {
  useLayoutEffect(() => {
    const element = ref.current;
    const scroller = element?.closest<HTMLElement>(TRANSCRIPT_SCROLLER_SELECTOR);
    if (!element || !scroller) {
      return undefined;
    }

    let state = scrollerHeightStates.get(scroller);
    if (!state) {
      const initialHeight = scroller.clientHeight;
      const elements = new Set<HTMLElement>();
      let observer: ResizeObserver | undefined;
      state = {
        observer: undefined,
        elements,
        height: initialHeight,
        lastBorderBlockSize: undefined,
      };
      if (typeof ResizeObserver !== "undefined") {
        const sharedState = state;
        observer = new ResizeObserver((entries) => {
          // Compare against border-box block size (which does not shift when
          // `.transcript-list__items` toggles pending-item bottom padding) so
          // width-only and padding-only deliveries skip layout reads and writes.
          const borderBlockSize = entries?.[0]?.borderBoxSize?.[0]?.blockSize;
          if (borderBlockSize !== undefined && borderBlockSize > 0) {
            if (sharedState.lastBorderBlockSize === borderBlockSize) {
              return;
            }
            sharedState.lastBorderBlockSize = borderBlockSize;
          }
          const next = scroller.clientHeight;
          if (next <= 0 || next === sharedState.height) {
            return;
          }
          sharedState.height = next;
          for (const target of sharedState.elements) {
            applyScrollportHeight(target, next);
          }
        });
        observer.observe(scroller, { box: "border-box" });
        state.observer = observer;
      }
      scrollerHeightStates.set(scroller, state);
    } else if (state.height <= 0) {
      state.height = scroller.clientHeight;
    }

    state.elements.add(element);
    applyScrollportHeight(element, state.height);

    const activeState = state;
    return () => {
      activeState.elements.delete(element);
      if (activeState.elements.size === 0) {
        activeState.observer?.disconnect();
        if (scrollerHeightStates.get(scroller) === activeState) {
          scrollerHeightStates.delete(scroller);
        }
      }
    };
  }, [mounted, ref]);
}

/**
 * How far the scroller must move so a disclosure control sits where it was
 * clicked. `before` and `after` are the control's viewport tops around the
 * toggle; the result is added to `scrollTop`. Sub-pixel drift is left alone.
 */
export function disclosureScrollCorrection(before: number, after: number): number {
  const delta = after - before;
  return Math.abs(delta) < 1 ? 0 : delta;
}

/**
 * Keeps a clicked disclosure control under the pointer.
 *
 * Collapsing from a pinned header removes the body above the scroll position,
 * so without a correction the header's own row lands far above the viewport.
 * Expanding the last row of a transcript that follows its bottom did the
 * reverse: the growth was read as new output and the row was scrolled away.
 * `onLayoutChange` lets the list drop bottom-follow for a toggle that changed
 * the content's height; a control that opens a popup (`aria-haspopup`) is
 * never one of these and is ignored.
 *
 * The listener is native and on the scroller, below React's root listener, so
 * it reads the control's position before React commits the toggle. React
 * flushes a click's updates before the task ends, so the frame callback sees
 * the committed layout and corrects it before it is painted.
 */
export function installDisclosureAnchor(
  scroller: HTMLElement,
  onLayoutChange: () => void,
): () => void {
  let frame: number | undefined;
  const cancel = () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
  };
  const onClick = (event: MouseEvent) => {
    const control = event.target instanceof Element
      ? event.target.closest<HTMLElement>("[aria-expanded]")
      : null;
    // A popup's button carries aria-expanded too. It opens over the content
    // and resizes nothing, and while a turn streams the content grows on its
    // own, so it must not be mistaken for the cause.
    if (!control || !scroller.contains(control) || control.hasAttribute("aria-haspopup")) {
      return;
    }
    const before = control.getBoundingClientRect().top;
    const heightBefore = scroller.scrollHeight;
    cancel();
    frame = requestAnimationFrame(() => {
      frame = undefined;
      if (!control.isConnected || scroller.scrollHeight === heightBefore) {
        return;
      }
      onLayoutChange();
      const correction = disclosureScrollCorrection(
        before,
        control.getBoundingClientRect().top,
      );
      if (correction !== 0) {
        scroller.scrollTop += correction;
      }
    });
  };
  const takeover = ["keydown", "wheel", "pointerdown", "touchstart"] as const;
  for (const event of takeover) scroller.addEventListener(event, cancel, { passive: true });
  scroller.addEventListener("click", onClick);
  return () => {
    cancel();
    for (const event of takeover) scroller.removeEventListener(event, cancel);
    scroller.removeEventListener("click", onClick);
  };
}

const bottomGlueDetachers = new WeakMap<HTMLElement, () => void>();
let registeredBottomGlueDetacherCount = 0;

/**
 * Registers the callback that releases bottom-follow (and cancels any pending
 * bottom-follow frame) for a mounted transcript scroller.
 */
export function registerTranscriptBottomGlueDetacher(
  scroller: HTMLElement,
  detach: () => void,
): () => void {
  const isNewScroller = !bottomGlueDetachers.has(scroller);
  bottomGlueDetachers.set(scroller, detach);
  if (isNewScroller) {
    registeredBottomGlueDetacherCount += 1;
  }
  return () => {
    if (bottomGlueDetachers.get(scroller) === detach) {
      bottomGlueDetachers.delete(scroller);
      registeredBottomGlueDetacherCount = Math.max(
        0,
        registeredBottomGlueDetacherCount - 1,
      );
    }
  };
}

/**
 * Releases bottom-follow on the transcript scroller associated with `target`
 * before a programmatic scroll (`scrollIntoView`). Accepts either an element
 * inside `.transcript-list__items` or an ancestor such as `.transcript-panel`.
 * Safe to call outside a transcript.
 */
export function detachTranscriptBottomGlue(
  target: Element | null | undefined,
): void {
  if (!target || registeredBottomGlueDetacherCount === 0) {
    return;
  }
  const scroller = target.closest<HTMLElement>(TRANSCRIPT_SCROLLER_SELECTOR)
    ?? target.querySelector<HTMLElement>(TRANSCRIPT_SCROLLER_SELECTOR);
  if (scroller) {
    bottomGlueDetachers.get(scroller)?.();
  }
}
