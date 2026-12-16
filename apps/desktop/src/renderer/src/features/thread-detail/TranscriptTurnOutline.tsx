import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from "react";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useEventCallback } from "../../lib/useEventCallback";
import { isSidebarResizing, subscribeSidebarResizing } from "../../lib/sidebar-resize-signal";
import { statusPulseRef } from "../../lib/status-pulse";
import {
  bucketTurnTicks,
  rowAtReadingLine,
  selectCurrentTurn,
  tickAtFraction,
  turnOutlinePlacement,
  TURN_OUTLINE_MAX_TICKS,
  type MeasuredRow,
  type TurnOutlineItem,
  type TurnOutlinePlacement,
  type TurnOutlineStatus,
} from "./turn-outline";

/** Hover rests this long on the rail before the outline opens. */
const OPEN_DELAY_MS = 200;
/** The outline stays this long after the pointer leaves it. */
const CLOSE_GRACE_MS = 250;
/** The reading line: this far below the pane's top, or a quarter down. */
const READING_LINE_PX = 120;
/** Each mark needs this much rail: a 2px mark and a 2px gap. */
const MIN_TICK_PITCH_PX = 4;
const MAX_TICK_PITCH_PX = 8;
/** The rail takes at most this share of the pane's height. */
const RAIL_HEIGHT_SHARE = 0.6;
const RAIL_MAX_HEIGHT_PX = 360;
const BOTTOM_ROUNDING_PX = 2;
const PANEL_MAX_HEIGHT_PX = 420;
const PANEL_PANE_MARGIN_PX = 24;

const STATUS_LABEL: Record<TurnOutlineStatus, string> = {
  running: "Running",
  approval: "Approval",
  failed: "Failed",
};

type Props = {
  turns: readonly TurnOutlineItem[];
  /** The transcript's scroller (`.transcript-list__items`). */
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  /** Ids of the rows currently in the DOM, in row order. */
  mountedRowIds: RefObject<readonly string[]>;
  /** The row index of a mounted row id. */
  rowIndexOf: (rowId: string) => number | undefined;
  onJump: (turn: TurnOutlineItem) => void;
};

function rowBox(row: HTMLElement): { top: number; bottom: number } {
  const rect = row.getBoundingClientRect();
  if (rect.height > 0) return { top: rect.top, bottom: rect.bottom };
  // A row is `display: contents` until the list virtualizes, so it has no
  // box of its own. Its children do.
  const first = row.firstElementChild?.getBoundingClientRect();
  const last = row.lastElementChild?.getBoundingClientRect();
  return first && last ? { top: first.top, bottom: last.bottom } : { top: 0, bottom: 0 };
}

/**
 * Whether keyboard focus is inside the outline. A mouse click focuses the
 * rail or a row too, and that focus must not hold the list open over the
 * transcript once the pointer leaves.
 */
function keyboardFocusWithin(root: HTMLElement | null): boolean {
  const active = root?.ownerDocument.activeElement;
  if (!root || !active || !root.contains(active)) return false;
  try {
    return active.matches(":focus-visible");
  } catch {
    return false;
  }
}

function formatTurnTime(time: number | undefined): string | undefined {
  if (time === undefined) return undefined;
  const date = new Date(time);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/**
 * The turn outline: a rail of marks along the transcript's right edge, one
 * per operator prompt, with the outline's list beside it on hover or focus.
 *
 * It reads the scroll position on its own, in an animation frame, from the
 * rows that are mounted, and renders only when the turn in view changes, so
 * the transcript itself never re-renders for the scroll-spy.
 */
export const TranscriptTurnOutline = memo(function TranscriptTurnOutline({
  turns,
  scrollContainerRef,
  mountedRowIds,
  rowIndexOf,
  onJump,
}: Props) {
  const panelId = useId();
  const rootRef = useRef<HTMLElement>(null);
  const railRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const [current, setCurrent] = useState<number | undefined>(undefined);
  const [layout, setLayout] = useState<{ placement: TurnOutlinePlacement; railHeight: number; panelHeight: number }>({
    placement: "hidden",
    railHeight: RAIL_MAX_HEIGHT_PX,
    panelHeight: PANEL_MAX_HEIGHT_PX,
  });
  const [open, setOpen] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const openTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const closeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const turnRowIndices = useMemo(() => turns.map(turn => turn.rowIndex), [turns]);
  const measure = useEventCallback(() => {
    const scroller = scrollContainerRef.current;
    // No rail, no reading: a narrow pane pays nothing for the scroll-spy.
    if (!scroller || layout.placement === "hidden" || turns.length === 0) return;
    const atBottom = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= BOTTOM_ROUNDING_PX;
    let reading: number | undefined;
    if (!atBottom) {
      const top = scroller.getBoundingClientRect().top;
      const line = top + Math.min(READING_LINE_PX, scroller.clientHeight / 4);
      const measured: MeasuredRow[] = [];
      const doc = scroller.ownerDocument;
      // Mounted rows only, in order, and only until one starts below the
      // line: the work is bounded by the transcript's window, not its length.
      for (const id of mountedRowIds.current ?? []) {
        const element = doc.getElementById(id);
        const index = element ? rowIndexOf(id) : undefined;
        if (!element || index === undefined) continue;
        const box = rowBox(element);
        measured.push({ index, ...box });
        if (box.bottom > box.top && box.top > line) break;
      }
      reading = rowAtReadingLine(measured, line);
    }
    const next = selectCurrentTurn(turnRowIndices, reading, atBottom);
    setCurrent(previous => previous === next ? previous : next);
  });

  useLayoutEffect(() => {
    measure();
  }, [layout.placement, measure, turns]);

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

  // Width decides where the rail sits (or whether it shows); height decides
  // how many marks fit. Both come from the transcript list's box.
  useLayoutEffect(() => {
    const list = scrollContainerRef.current?.parentElement;
    if (!list) return undefined;
    const apply = (width: number, height: number) => {
      if (isSidebarResizing()) return;
      const railHeight = Math.floor(Math.min(RAIL_MAX_HEIGHT_PX, height * RAIL_HEIGHT_SHARE));
      // The transcript list clips its overflow, so the list stays inside it.
      const panelHeight = Math.max(0, Math.floor(Math.min(PANEL_MAX_HEIGHT_PX, height - PANEL_PANE_MARGIN_PX)));
      const placement = turnOutlinePlacement(width);
      setLayout(previous =>
        previous.placement === placement && previous.railHeight === railHeight && previous.panelHeight === panelHeight
          ? previous
          : { placement, railHeight, panelHeight });
    };
    const read = () => {
      const rect = list.getBoundingClientRect();
      apply(rect.width, rect.height);
    };
    read();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => read());
    observer.observe(list);
    const unsubscribe = subscribeSidebarResizing(active => {
      if (!active) read();
    });
    return () => {
      observer.disconnect();
      unsubscribe();
    };
  }, [scrollContainerRef]);

  useEffect(() => () => {
    clearTimeout(openTimer.current);
    clearTimeout(closeTimer.current);
  }, []);

  const close = useCallback(() => {
    clearTimeout(openTimer.current);
    clearTimeout(closeTimer.current);
    setOpen(false);
  }, []);
  // Escape belongs to the outline only while it holds focus. Opened by a
  // hover, it must not take an Escape meant for the find bar or composer.
  useDismissableLayer({
    open: open && focusWithin,
    onDismiss: close,
    surfaceRef: rootRef,
    triggerRef: railRef,
  });

  const focusItem = useCallback((index: number | undefined) => {
    // The list renders only while open; wait for its commit.
    requestAnimationFrame(() => {
      const items = listRef.current?.querySelectorAll<HTMLButtonElement>(".turn-outline__item");
      if (!items?.length) return;
      const target = items[Math.min(items.length - 1, Math.max(0, index ?? items.length - 1))]!;
      target.focus();
      target.scrollIntoView?.({ block: "nearest" });
    });
  }, []);

  const maxTicks = Math.max(1, Math.min(TURN_OUTLINE_MAX_TICKS, Math.floor(layout.railHeight / MIN_TICK_PITCH_PX)));
  const ticks = useMemo(() => bucketTurnTicks(turns, current, maxTicks), [current, maxTicks, turns]);

  if (layout.placement === "hidden" || turns.length === 0) {
    return null;
  }

  const jump = (index: number) => {
    const turn = turns[index];
    if (!turn) return;
    setCurrent(index);
    onJump(turn);
  };

  const onRailClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (event.detail === 0) {
      // Enter or Space: open the list on the turn in view.
      clearTimeout(closeTimer.current);
      setOpen(true);
      focusItem(current);
      return;
    }
    const marks = event.currentTarget.querySelector(".turn-outline__marks");
    const rect = (marks ?? event.currentTarget).getBoundingClientRect();
    const tick = tickAtFraction(ticks.length, rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0);
    const target = ticks[tick];
    if (target) jump(target.turn);
  };

  const onRailKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    clearTimeout(closeTimer.current);
    setOpen(true);
    focusItem(current);
  };

  const onListKeyDown = (event: KeyboardEvent<HTMLOListElement>) => {
    const items = [...(listRef.current?.querySelectorAll<HTMLButtonElement>(".turn-outline__item") ?? [])];
    const at = items.indexOf(event.target as HTMLButtonElement);
    if (at < 0) return;
    const move = event.key === "ArrowDown" ? at + 1
      : event.key === "ArrowUp" ? at - 1
        : event.key === "Home" ? 0
          : event.key === "End" ? items.length - 1
            : undefined;
    if (move === undefined) return;
    event.preventDefault();
    const target = items[Math.min(items.length - 1, Math.max(0, move))]!;
    target.focus();
    target.scrollIntoView?.({ block: "nearest" });
  };

  const pitch = Math.max(MIN_TICK_PITCH_PX, Math.min(MAX_TICK_PITCH_PX, Math.floor(layout.railHeight / ticks.length)));
  const currentTurn = current === undefined ? undefined : turns[current];

  return (
    <nav
      ref={rootRef}
      className="turn-outline"
      aria-label="Turn outline"
      data-placement={layout.placement}
      data-open={open || undefined}
      onPointerEnter={(event) => {
        if (event.pointerType === "touch") return;
        clearTimeout(closeTimer.current);
        if (!open) openTimer.current = setTimeout(() => setOpen(true), OPEN_DELAY_MS);
      }}
      onPointerLeave={() => {
        clearTimeout(openTimer.current);
        closeTimer.current = setTimeout(() => {
          if (!keyboardFocusWithin(rootRef.current)) setOpen(false);
        }, CLOSE_GRACE_MS);
      }}
      onFocus={(event) => {
        setFocusWithin(true);
        // Keyboard arrival opens the list; a click's focus leaves it to the
        // hover, and focus moving between the rail and rows changes nothing.
        if (rootRef.current?.contains(event.relatedTarget as Node | null)) return;
        if (!keyboardFocusWithin(rootRef.current)) return;
        clearTimeout(closeTimer.current);
        setOpen(true);
      }}
      onBlur={(event) => {
        if (rootRef.current?.contains(event.relatedTarget as Node | null)) return;
        setFocusWithin(false);
        close();
      }}
    >
      <div
        className="turn-outline__panel"
        id={panelId}
        hidden={!open}
        style={{ maxHeight: `${layout.panelHeight}px` }}
      >
        {open ? (
          <>
            <div className="turn-outline__head">
              <span className="turn-outline__eyebrow">Turns</span>
              <span className="turn-outline__count">{turns.length}</span>
            </div>
            <ol ref={listRef} className="turn-outline__list" onKeyDown={onListKeyDown}>
              {turns.map((turn, index) => {
                const time = formatTurnTime(turn.time);
                return (
                  <li key={turn.rowId}>
                    <button
                      type="button"
                      className="turn-outline__item"
                      tabIndex={-1}
                      aria-current={index === current ? "true" : undefined}
                      onClick={() => jump(index)}
                    >
                      <span className="turn-outline__number" aria-hidden="true">{index + 1}</span>
                      <span className="turn-outline__text">{turn.preview}</span>
                      {turn.status ? (
                        <span className="turn-outline__meta" data-status={turn.status}>
                          <span
                            ref={turn.status === "running" ? statusPulseRef : undefined}
                            className={`turn-outline__dot${turn.status === "running" ? " turn-outline__pulse" : ""}`}
                            aria-hidden="true"
                          />
                          {STATUS_LABEL[turn.status]}
                        </span>
                      ) : time ? (
                        <span className="turn-outline__meta">{time}</span>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ol>
          </>
        ) : null}
      </div>
      <button
        ref={railRef}
        type="button"
        className="turn-outline__rail"
        aria-label={currentTurn
          ? `Turn outline, ${turns.length} turns, in turn ${(current ?? 0) + 1}`
          : `Turn outline, ${turns.length} turns`}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={onRailClick}
        onKeyDown={onRailKeyDown}
      >
        <span className="turn-outline__marks" style={{ gap: `${pitch - 2}px` }} aria-hidden="true">
          {ticks.map(tick => (
            <span
              key={`${tick.first}:${tick.last}`}
              ref={tick.status === "running" ? statusPulseRef : undefined}
              className={`turn-outline__tick${tick.status === "running" ? " turn-outline__pulse" : ""}`}
              data-status={tick.status}
              data-current={tick.current || undefined}
            />
          ))}
        </span>
      </button>
    </nav>
  );
});
