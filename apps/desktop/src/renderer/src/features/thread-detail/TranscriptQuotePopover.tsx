import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { QuoteIcon } from "../../icons";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import {
  formatQuoteBlock,
  placeQuotePopover,
  quotableSelection,
  selectionToQuoteMarkdown,
  type QuoteBox,
  type QuotePopoverPlacement,
} from "./transcript-quote";

/**
 * After a scroll stops for this long, a selection that is still there gets
 * its Quote button back at the selection's new place.
 */
export const QUOTE_POPOVER_SCROLL_SETTLE_MS = 160;

type SelectionEnds = Pick<Range, "startContainer" | "startOffset" | "endContainer" | "endOffset">;

function sameEnds(left: SelectionEnds | undefined, right: SelectionEnds): boolean {
  return left !== undefined
    && left.startContainer === right.startContainer
    && left.startOffset === right.startOffset
    && left.endContainer === right.endContainer
    && left.endOffset === right.endOffset;
}

/**
 * The selected part of one answer's prose in `scroller`, and that answer.
 * `selected` is the live selection range, which a dismissal is keyed to.
 */
function readQuotableSelection(
  scroller: Element,
): { range: Range; answer: Element; selected: Range } | undefined {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return undefined;
  const selected = selection.getRangeAt(0);
  // A virtual row that unmounted takes its text nodes with it.
  if (!selected.startContainer.isConnected || !selected.endContainer.isConnected) return undefined;
  const quotable = quotableSelection(selected, scroller);
  return quotable ? { ...quotable, selected } : undefined;
}

/** Whether either end of the selection lies in `scroller`. */
function selectionTouches(scroller: Element): boolean {
  const selection = document.getSelection();
  if (!selection || selection.rangeCount === 0) return false;
  return (selection.anchorNode !== null && scroller.contains(selection.anchorNode))
    || (selection.focusNode !== null && scroller.contains(selection.focusNode));
}

function toBox(rect: DOMRect | DOMRectReadOnly): QuoteBox {
  return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
}

/**
 * The bottom edge of any sticky header stuck to the top of `scroller` at
 * column `x`, or `top` when none is. Stacked headers are followed down.
 */
function stuckHeaderBottom(scroller: Element, top: number, x: number): number {
  if (typeof document.elementFromPoint !== "function") return top;
  let edge = top;
  for (let step = 0; step < 4; step += 1) {
    let node: Element | null = document.elementFromPoint(x, edge + 1);
    let sticky: Element | undefined;
    while (node && node !== scroller && scroller.contains(node)) {
      if (window.getComputedStyle(node).position === "sticky") sticky = node;
      node = node.parentElement;
    }
    if (!sticky || node !== scroller) break;
    const bottom = sticky.getBoundingClientRect().bottom;
    if (bottom <= edge + 1) break;
    edge = bottom;
  }
  return edge;
}

/**
 * The Quote button that floats beside a selection in an assistant answer.
 *
 * It shows once a pointer selection ends, or as a keyboard selection grows,
 * and fades out when the selection collapses or leaves the answer, the pane
 * scrolls (coming back once the scroll settles), the window loses focus
 * (coming back with it), or Escape dismisses it. It never shows mid-drag. Pressing it hands `onQuote` the passage as a Markdown
 * quote and clears the selection.
 */
export function TranscriptQuotePopover(props: {
  scrollContainerRef: RefObject<HTMLElement | null>;
  onQuote: (quote: string) => void;
}) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<{ placement?: QuotePopoverPlacement; open: boolean }>({ open: false });
  // The surface joins <body> only once there is a selection to show it for.
  // Every open tooltip watches <body>'s children for changes that could move
  // its anchor, so a surface mounted with the transcript (or each time its
  // thread's composer comes and goes) cost those tooltips a layout read.
  const [mounted, setMounted] = useState(false);
  const openRef = useRef(view.open);
  openRef.current = view.open;
  const draggingRef = useRef(false);
  const frameRef = useRef<number | undefined>(undefined);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // The selection Escape dismissed. It stays dismissed until it changes.
  const dismissedRef = useRef<SelectionEnds | undefined>(undefined);
  const onQuoteRef = useRef(props.onQuote);
  onQuoteRef.current = props.onQuote;

  const hide = useCallback(() => {
    setView((current) => current.open ? { ...current, open: false } : current);
  }, []);

  const evaluate = useCallback(() => {
    const scroller = props.scrollContainerRef.current;
    const surface = surfaceRef.current;
    const quotable = scroller ? readQuotableSelection(scroller) : undefined;
    if (!scroller || !quotable) {
      // A selection that went away may come back with the same ends, as a
      // second double-click on the same word does; it gets its button again.
      dismissedRef.current = undefined;
      hide();
      return;
    }
    if (sameEnds(dismissedRef.current, quotable.selected)) return;
    if (!surface) {
      // First selection worth a button: mount the surface, then place it once
      // it can be measured (the layout effect below looks again).
      setMounted(true);
      return;
    }
    dismissedRef.current = undefined;
    const lines = typeof quotable.range.getClientRects === "function"
      ? Array.from(quotable.range.getClientRects(), toBox)
      : [];
    const pane = scroller.getBoundingClientRect();
    const firstLine = lines.find((line) => line.right > line.left);
    const probeX = firstLine
      ? Math.min(Math.max((firstLine.left + firstLine.right) / 2, pane.left + 1), pane.right - 1)
      : (pane.left + pane.right) / 2;
    const paneTop = Math.max(pane.top, 0);
    const bounds: QuoteBox = {
      top: stuckHeaderBottom(scroller, paneTop, probeX),
      bottom: Math.min(pane.bottom, window.innerHeight),
      left: Math.max(pane.left, 0),
      right: Math.min(pane.right, window.innerWidth),
    };
    const placement = placeQuotePopover({
      lines,
      bounds,
      size: { width: surface.offsetWidth, height: surface.offsetHeight },
    });
    if (!placement) {
      hide();
      return;
    }
    setView({ placement, open: true });
  }, [hide, props.scrollContainerRef]);

  const scheduleEvaluate = useCallback(() => {
    if (frameRef.current !== undefined) cancelAnimationFrame(frameRef.current);
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = undefined;
      evaluate();
    });
  }, [evaluate]);

  useEffect(() => {
    const scroller = props.scrollContainerRef.current;
    if (!scroller) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      draggingRef.current = true;
      dismissedRef.current = undefined;
      hide();
    };
    const onPointerUp = () => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      scheduleEvaluate();
    };
    const onSelectionChange = () => {
      if (draggingRef.current) return;
      // Every caret move in any field fires this document-wide. Only the pane
      // holding the selection, or a button already showing (which may need to
      // close), has work to do, so N mounted transcripts cost one look, not N.
      if (!openRef.current && !selectionTouches(scroller)) return;
      scheduleEvaluate();
    };
    const onScroll = () => {
      hide();
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = setTimeout(() => {
        // A drag that runs past the pane's edge scrolls it; the drag's own
        // end looks at the selection, so the button never appears under it.
        if (!draggingRef.current) evaluate();
      }, QUOTE_POPOVER_SCROLL_SETTLE_MS);
    };
    const onBlur = () => {
      draggingRef.current = false;
      clearTimeout(settleTimerRef.current);
      hide();
    };
    // The selection outlives a trip to another window; so does its button.
    const onFocus = () => {
      if (!draggingRef.current) scheduleEvaluate();
    };
    scroller.addEventListener("pointerdown", onPointerDown);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("pointerup", onPointerUp);
    document.addEventListener("pointercancel", onPointerUp);
    document.addEventListener("selectionchange", onSelectionChange);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    window.addEventListener("resize", onScroll);
    return () => {
      scroller.removeEventListener("pointerdown", onPointerDown);
      scroller.removeEventListener("scroll", onScroll);
      document.removeEventListener("pointerup", onPointerUp);
      document.removeEventListener("pointercancel", onPointerUp);
      document.removeEventListener("selectionchange", onSelectionChange);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("resize", onScroll);
      clearTimeout(settleTimerRef.current);
      if (frameRef.current !== undefined) cancelAnimationFrame(frameRef.current);
    };
  }, [evaluate, hide, props.scrollContainerRef, scheduleEvaluate]);

  useDismissableLayer({
    open: view.open,
    surfaceRef,
    dismissOnExternalFocus: true,
    onDismiss: () => {
      const scroller = props.scrollContainerRef.current;
      const quotable = scroller ? readQuotableSelection(scroller) : undefined;
      if (quotable) {
        const { startContainer, startOffset, endContainer, endOffset } = quotable.selected;
        dismissedRef.current = { startContainer, startOffset, endContainer, endOffset };
      }
      // The button is about to hide; a keyboard user who was on it goes back
      // to the transcript rather than to nowhere.
      if (surfaceRef.current?.contains(document.activeElement)) {
        scroller?.focus({ preventScroll: true });
      }
      hide();
    },
  });

  const quote = () => {
    const scroller = props.scrollContainerRef.current;
    const quotable = scroller ? readQuotableSelection(scroller) : undefined;
    const markdown = quotable ? selectionToQuoteMarkdown(quotable.range, quotable.answer) : undefined;
    hide();
    if (!markdown) return;
    document.getSelection()?.removeAllRanges();
    onQuoteRef.current(formatQuoteBlock(markdown));
  };

  useLayoutEffect(() => {
    if (mounted) evaluate();
  }, [mounted, evaluate]);

  if (!mounted) return null;
  const placement = view.placement;
  return createPortal(
    <div
      ref={surfaceRef}
      className="transcript-quote-popover"
      data-open={view.open ? "true" : "false"}
      data-side={placement?.side ?? "above"}
      style={placement ? { left: placement.left, top: placement.top } : undefined}
    >
      <button
        type="button"
        className="transcript-quote-popover__button"
        aria-label="Quote in composer"
        tabIndex={view.open ? 0 : -1}
        // Keep the selection and the focus where they are until the click.
        onPointerDown={(event) => event.preventDefault()}
        onMouseDown={(event) => event.preventDefault()}
        onClick={quote}
      >
        <QuoteIcon aria-hidden="true" size={14} />
        Quote
      </button>
    </div>,
    document.body,
  );
}
