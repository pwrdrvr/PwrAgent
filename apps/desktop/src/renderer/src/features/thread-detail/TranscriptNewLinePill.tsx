import { memo, useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { ArrowUpIcon } from "../../icons";
import { useEventCallback } from "../../lib/useEventCallback";
import { isSidebarResizing } from "../../lib/sidebar-resize-signal";
import { rowViewportSide } from "./turn-outline-dom";

type Props = {
  /** The row the "New" line sits above. */
  rowId: string;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  mountedRowIds: RefObject<readonly string[]>;
  rowIndexOf: (rowId: string) => number | undefined;
  onJump: (rowId: string) => void;
};

/**
 * "Jump to new": shown while the "New" line is above the view and the reader
 * has not seen it yet. A thread opens at its latest row, so unread work that
 * runs longer than the pane starts out of sight. Once the line has been on
 * screen, or the pill used, it stays away for that line.
 */
export const TranscriptNewLinePill = memo(function TranscriptNewLinePill({
  rowId,
  scrollContainerRef,
  mountedRowIds,
  rowIndexOf,
  onJump,
}: Props) {
  const [state, setState] = useState<{ rowId: string; above: boolean; seen: boolean }>(
    { rowId, above: false, seen: false },
  );
  const current = state.rowId === rowId ? state : { rowId, above: false, seen: false };

  const measure = useEventCallback(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    const side = rowViewportSide(scroller, rowId, mountedRowIds.current ?? [], rowIndexOf);
    setState(previous => {
      const base = previous.rowId === rowId ? previous : { rowId, above: false, seen: false };
      const above = side === "above";
      const seen = base.seen || side === "visible";
      return base.above === above && base.seen === seen && base === previous ? previous : { rowId, above, seen };
    });
  });

  // A layout pass can settle after the bottom-glue scroll that opens a
  // thread; read once now and again on the next frame.
  useLayoutEffect(() => {
    measure();
    const frame = requestAnimationFrame(() => measure());
    return () => cancelAnimationFrame(frame);
  }, [measure, rowId]);

  useEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller) return undefined;
    let frame: number | undefined;
    const onScroll = () => {
      if (frame !== undefined || isSidebarResizing()) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        measure();
      });
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [measure, scrollContainerRef]);

  if (current.seen || !current.above) return null;

  return (
    <button
      type="button"
      className="transcript-list__jump-new"
      onClick={() => {
        setState({ rowId, above: false, seen: true });
        onJump(rowId);
      }}
    >
      <ArrowUpIcon size={12} aria-hidden="true" />
      Jump to new
    </button>
  );
});
