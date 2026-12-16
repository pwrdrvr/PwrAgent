import { rowAtReadingLine, type MeasuredRow } from "./turn-outline";

/**
 * Reading the transcript's scroll position for the turn outline, the "New"
 * line's pill and the previous/next turn keys. Only rows that are mounted
 * are measured, and only until one starts below the reading line, so the
 * work is bounded by the transcript's window, not its length.
 */

/** The reading line: this far below the pane's top, or a quarter down. */
const READING_LINE_PX = 120;
const BOTTOM_ROUNDING_PX = 2;
/** Where a jump lands a row's top: just under the 18px top fade. */
export const TURN_LANDING_INSET_PX = 24;

export function rowBox(row: HTMLElement): { top: number; bottom: number } {
  const rect = row.getBoundingClientRect();
  if (rect.height > 0) return { top: rect.top, bottom: rect.bottom };
  // A row is `display: contents` until the list virtualizes, so it has no
  // box of its own. Its children do.
  const first = row.firstElementChild?.getBoundingClientRect();
  const last = row.lastElementChild?.getBoundingClientRect();
  return first && last ? { top: first.top, bottom: last.bottom } : { top: 0, bottom: 0 };
}

export type ReadingPosition = {
  atBottom: boolean;
  /** Row index under the reading line, when one is measured. */
  reading?: number;
};

export function readReadingPosition(
  scroller: HTMLElement,
  mountedRowIds: readonly string[],
  rowIndexOf: (rowId: string) => number | undefined,
): ReadingPosition {
  const atBottom = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= BOTTOM_ROUNDING_PX;
  if (atBottom) return { atBottom };
  const top = scroller.getBoundingClientRect().top;
  const line = top + Math.min(READING_LINE_PX, scroller.clientHeight / 4);
  const measured: MeasuredRow[] = [];
  const doc = scroller.ownerDocument;
  for (const id of mountedRowIds) {
    const element = doc.getElementById(id);
    const index = element ? rowIndexOf(id) : undefined;
    if (!element || index === undefined) continue;
    const box = rowBox(element);
    measured.push({ index, ...box });
    if (box.bottom > box.top && box.top > line) break;
  }
  return { atBottom, reading: rowAtReadingLine(measured, line) };
}

/**
 * Where a row is against the scroller's viewport: "above", "visible" or
 * "below". An unmounted row is placed by its index against the mounted ones.
 */
export function rowViewportSide(
  scroller: HTMLElement,
  rowId: string,
  mountedRowIds: readonly string[],
  rowIndexOf: (rowId: string) => number | undefined,
): "above" | "visible" | "below" | undefined {
  const element = scroller.ownerDocument.getElementById(rowId);
  if (element && scroller.contains(element)) {
    const box = rowBox(element);
    if (box.bottom <= box.top) return undefined;
    const view = scroller.getBoundingClientRect();
    if (box.bottom <= view.top) return "above";
    if (box.top >= view.bottom) return "below";
    return "visible";
  }
  const index = rowIndexOf(rowId);
  const first = mountedRowIds[0] === undefined ? undefined : rowIndexOf(mountedRowIds[0]);
  if (index === undefined || first === undefined) return undefined;
  return index < first ? "above" : "below";
}

/** A mounted row's top against the scroller's top, in pixels. */
export function mountedRowOffset(scroller: HTMLElement, rowId: string): number | undefined {
  const element = scroller.ownerDocument.getElementById(rowId);
  if (!element || !scroller.contains(element)) return undefined;
  const box = rowBox(element);
  if (box.bottom <= box.top) return undefined;
  return box.top - scroller.getBoundingClientRect().top;
}
