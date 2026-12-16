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
  type PointerEvent,
  type RefObject,
} from "react";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useEventCallback } from "../../lib/useEventCallback";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import { isSidebarResizing, subscribeSidebarResizing } from "../../lib/sidebar-resize-signal";
import { statusPulseRef } from "../../lib/status-pulse";
import {
  bucketTurnTicks,
  filterTurns,
  selectCurrentTurn,
  tickAtFraction,
  turnOutlinePlacement,
  TURN_OUTLINE_MAX_TICKS,
  TURN_OUTLINE_PREVIEW_MAX_TURNS,
  type TurnOutlineItem,
  type TurnOutlinePlacement,
  type TurnOutlineStatus,
} from "./turn-outline";
import { readReadingPosition } from "./turn-outline-dom";

/** Hover rests this long on the rail before a long thread's list opens. */
const OPEN_DELAY_MS = 200;
/** The list stays this long after the pointer leaves it. */
const CLOSE_GRACE_MS = 250;
/** Each mark needs this much rail: a 2px mark and a 2px gap. */
const MIN_TICK_PITCH_PX = 4;
const MAX_TICK_PITCH_PX = 8;
/** The rail takes at most this share of the pane's height. */
const RAIL_HEIGHT_SHARE = 0.6;
const RAIL_MAX_HEIGHT_PX = 360;
const PANEL_MAX_HEIGHT_PX = 420;
/** Room the list leaves in the pane, centred on the rail. */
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
 * The turn outline: a rail of marks along the transcript's left edge, one
 * per operator prompt. The right edge is the scrollbar's, the find bar's and
 * the to-do cards'. In a pane too narrow for a gutter beside the chat column,
 * the scroller's left padding makes room for the rail.
 *
 * - A short thread (each turn its own mark, at most 20) previews the mark
 *   under the pointer at once: the prompt, the start of its answer, its time
 *   and state. A click jumps.
 * - A longer thread opens the outline's list after the pointer rests on the
 *   rail, with a filter past 20 turns.
 * - Keyboard focus opens the list in every mode.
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
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const [current, setCurrent] = useState<number | undefined>(undefined);
  const [layout, setLayout] = useState<{ placement: TurnOutlinePlacement; railHeight: number; paneHeight: number }>({
    placement: "hidden",
    railHeight: RAIL_MAX_HEIGHT_PX,
    paneHeight: PANEL_MAX_HEIGHT_PX + PANEL_PANE_MARGIN_PX,
  });
  const [open, setOpen] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const [query, setQuery] = useState("");
  const [hoveredTick, setHoveredTick] = useState<number | undefined>(undefined);
  const openTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const closeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const preview = useViewportTooltip({ className: "viewport-tooltip turn-outline__preview", placement: "beside" });

  const turnRowIndices = useMemo(() => turns.map(turn => turn.rowIndex), [turns]);
  const measure = useEventCallback(() => {
    const scroller = scrollContainerRef.current;
    // No outline, no reading: a narrow pane pays nothing for the scroll-spy.
    if (!scroller || layout.placement === "hidden" || turns.length === 0) return;
    const position = readReadingPosition(scroller, mountedRowIds.current ?? [], rowIndexOf);
    const next = selectCurrentTurn(turnRowIndices, position.reading, position.atBottom);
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

  // Width decides the placement; height decides how many marks fit and how
  // tall the list may grow. Both come from the transcript list's box.
  useLayoutEffect(() => {
    const list = scrollContainerRef.current?.parentElement;
    if (!list) return undefined;
    const read = () => {
      if (isSidebarResizing()) return;
      const rect = list.getBoundingClientRect();
      const railHeight = Math.floor(Math.min(RAIL_MAX_HEIGHT_PX, rect.height * RAIL_HEIGHT_SHARE));
      const placement = turnOutlinePlacement(rect.width);
      const paneHeight = Math.floor(rect.height);
      setLayout(previous =>
        previous.placement === placement && previous.railHeight === railHeight && previous.paneHeight === paneHeight
          ? previous
          : { placement, railHeight, paneHeight });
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
    setQuery("");
  }, []);
  // Escape belongs to the outline only while it holds focus. Opened by a
  // hover, it must not take an Escape meant for the find bar or composer.
  useDismissableLayer({
    open: open && focusWithin,
    onDismiss: close,
    surfaceRef: rootRef,
    triggerRef,
  });

  const focusItem = useCallback((index: number | undefined) => {
    // The list renders only while open; wait for its commit.
    requestAnimationFrame(() => {
      const list = listRef.current;
      const items = list?.querySelectorAll<HTMLButtonElement>(".turn-outline__item");
      if (!list || !items?.length) return;
      const target = (index === undefined ? null : list.querySelector<HTMLButtonElement>(`[data-turn-index="${index}"]`))
        ?? items[items.length - 1]!;
      target.focus();
      target.scrollIntoView?.({ block: "nearest" });
    });
  }, []);

  const maxTicks = Math.max(1, Math.min(TURN_OUTLINE_MAX_TICKS, Math.floor(layout.railHeight / MIN_TICK_PITCH_PX)));
  const ticks = useMemo(() => bucketTurnTicks(turns, current, maxTicks), [current, maxTicks, turns]);
  const filtering = turns.length > TURN_OUTLINE_PREVIEW_MAX_TURNS;
  const listed = useMemo(
    () => (filtering && query.trim() ? filterTurns(turns, query) : turns.map((_, index) => index)),
    [filtering, query, turns],
  );

  const placement = layout.placement;
  // Each mark its own turn, and few enough to scan: preview the mark itself.
  const previewMarks = ticks.length === turns.length
    && turns.length <= TURN_OUTLINE_PREVIEW_MAX_TURNS;

  const hidePreview = preview.hide;
  useEffect(() => {
    if (!previewMarks || open) hidePreview();
  }, [hidePreview, open, previewMarks]);

  if (placement === "hidden" || turns.length === 0) {
    return null;
  }

  const jump = (index: number) => {
    const turn = turns[index];
    if (!turn) return;
    setCurrent(index);
    onJump(turn);
  };

  const openFromKeyboard = () => {
    clearTimeout(closeTimer.current);
    setOpen(true);
    focusItem(current);
  };

  const tickUnderPointer = (target: HTMLElement, clientY: number) => {
    const marks = target.querySelector(".turn-outline__marks");
    const rect = (marks ?? target).getBoundingClientRect();
    return tickAtFraction(ticks.length, rect.height > 0 ? (clientY - rect.top) / rect.height : 0);
  };

  const showPreview = (tick: number) => {
    const index = ticks[tick]?.turn;
    const turn = index === undefined ? undefined : turns[index];
    const anchor = triggerRef.current?.querySelectorAll<HTMLElement>(".turn-outline__tick")[tick];
    if (index === undefined || !turn || !anchor) return;
    const time = formatTurnTime(turn.time);
    preview.show(anchor, (
      <span className="turn-outline__preview-body">
        <span className="turn-outline__preview-meta">
          {`Turn ${index + 1} of ${turns.length}`}
          {time ? ` · ${time}` : ""}
          {turn.status ? (
            <span className="turn-outline__preview-status" data-status={turn.status}>
              {` · ${STATUS_LABEL[turn.status]}`}
            </span>
          ) : null}
        </span>
        <span className="turn-outline__preview-prompt">{turn.preview}</span>
        {turn.reply ? <span className="turn-outline__preview-reply">{turn.reply}</span> : null}
      </span>
    ));
  };

  const onRailPointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    if (!previewMarks || open || event.pointerType === "touch") return;
    const tick = tickUnderPointer(event.currentTarget, event.clientY);
    if (tick === hoveredTick) return;
    setHoveredTick(tick);
    showPreview(tick);
  };

  const onTriggerClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (event.detail === 0) {
      // Enter or Space: open the list on the turn in view.
      openFromKeyboard();
      return;
    }
    const target = ticks[tickUnderPointer(event.currentTarget, event.clientY)];
    if (target) jump(target.turn);
  };

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    openFromKeyboard();
  };

  const onListKeyDown = (event: KeyboardEvent<HTMLOListElement>) => {
    const items = [...(listRef.current?.querySelectorAll<HTMLButtonElement>(".turn-outline__item") ?? [])];
    const at = items.indexOf(event.target as HTMLButtonElement);
    if (at < 0) return;
    if (event.key === "ArrowUp" && at === 0 && filterRef.current) {
      event.preventDefault();
      filterRef.current.focus();
      return;
    }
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

  const onFilterKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const first = listRef.current?.querySelector<HTMLButtonElement>(".turn-outline__item");
    if (event.key === "ArrowDown" && first) {
      event.preventDefault();
      first.focus();
    } else if (event.key === "Enter" && listed[0] !== undefined) {
      event.preventDefault();
      jump(listed[0]);
    }
  };

  const pitch = Math.max(MIN_TICK_PITCH_PX, Math.min(MAX_TICK_PITCH_PX, Math.floor(layout.railHeight / ticks.length)));
  const panelHeight = Math.max(0, Math.min(PANEL_MAX_HEIGHT_PX, layout.paneHeight - PANEL_PANE_MARGIN_PX));
  const position = current === undefined ? undefined : current + 1;
  const triggerLabel = position === undefined
    ? `Turn outline, ${turns.length} turns`
    : `Turn outline, ${turns.length} turns, in turn ${position}`;

  return (
    <nav
      ref={rootRef}
      className="turn-outline"
      aria-label="Turn outline"
      data-placement={placement}
      data-open={open || undefined}
      onPointerEnter={(event) => {
        if (event.pointerType === "touch" || previewMarks) return;
        clearTimeout(closeTimer.current);
        if (!open) openTimer.current = setTimeout(() => setOpen(true), OPEN_DELAY_MS);
      }}
      onPointerLeave={() => {
        clearTimeout(openTimer.current);
        setHoveredTick(undefined);
        preview.hide();
        closeTimer.current = setTimeout(() => {
          if (!keyboardFocusWithin(rootRef.current)) close();
        }, CLOSE_GRACE_MS);
      }}
      onFocus={(event) => {
        setFocusWithin(true);
        // Keyboard arrival opens the list; a click's focus leaves it to the
        // pointer, and focus moving between the trigger and rows changes nothing.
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
        style={{ maxHeight: `${panelHeight}px` }}
      >
        {open ? (
          <>
            <div className="turn-outline__head">
              <span className="turn-outline__eyebrow">Turns</span>
              <span className="turn-outline__count">
                {filtering && query.trim() ? `${listed.length} of ${turns.length}` : turns.length}
              </span>
            </div>
            {filtering ? (
              <input
                ref={filterRef}
                className="turn-outline__filter"
                type="search"
                value={query}
                placeholder="Filter prompts"
                aria-label="Filter prompts"
                onChange={(event) => setQuery(event.currentTarget.value)}
                onKeyDown={onFilterKeyDown}
              />
            ) : null}
            {listed.length === 0 ? (
              <p className="turn-outline__empty">No prompts match</p>
            ) : (
              <ol ref={listRef} className="turn-outline__list" onKeyDown={onListKeyDown}>
                {listed.map((index) => {
                  const turn = turns[index]!;
                  const time = formatTurnTime(turn.time);
                  return (
                    <li key={turn.rowId}>
                      <button
                        type="button"
                        className="turn-outline__item"
                        tabIndex={-1}
                        data-turn-index={index}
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
            )}
          </>
        ) : null}
      </div>
      <button
        ref={triggerRef}
        type="button"
        className="turn-outline__rail"
        aria-label={triggerLabel}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={onTriggerClick}
        onKeyDown={onTriggerKeyDown}
        onPointerMove={onRailPointerMove}
      >
        <span className="turn-outline__marks" style={{ gap: `${pitch - 2}px` }} aria-hidden="true">
          {ticks.map((tick, index) => (
            <span
              key={`${tick.first}:${tick.last}`}
              ref={tick.status === "running" ? statusPulseRef : undefined}
              className={`turn-outline__tick${tick.status === "running" ? " turn-outline__pulse" : ""}`}
              data-status={tick.status}
              data-current={tick.current || undefined}
              data-hovered={previewMarks && index === hoveredTick ? true : undefined}
            />
          ))}
        </span>
      </button>
      {preview.tooltipNode}
    </nav>
  );
});
