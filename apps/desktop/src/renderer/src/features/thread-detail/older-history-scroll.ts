/** Distance from the top of the transcript where scrolling up loads history. */
export const LOAD_OLDER_THRESHOLD_PX = 160;

/**
 * Whether one wheel event asks for earlier history.
 *
 * Every upward scroll near the top counts. Do not wait for a pause between
 * gestures: trackpad momentum sends events for a second or more after a flick,
 * so a reader who keeps flicking never leaves the gap that such a rule needs.
 * The caller allows one request at a time, and the loaded rows move the reader
 * away from the top.
 */
export function wheelRequestsOlderHistory(input: {
  deltaY: number;
  deltaX: number;
  ctrlKey: boolean;
  scrollTop: number;
}): boolean {
  return input.deltaY < 0
    && !input.ctrlKey
    && Math.abs(input.deltaY) >= Math.abs(input.deltaX)
    && input.scrollTop <= LOAD_OLDER_THRESHOLD_PX;
}

/**
 * Returns true if any scrollable element strictly inside `boundary` covering
 * `target` still has room to scroll upward, so wheeling inside a code block or
 * diff does not also load earlier history.
 */
export function canNestedAncestorScrollUp(
  target: EventTarget | null,
  boundary: HTMLElement,
): boolean {
  let current: Element | null = target instanceof Element ? target : null;
  while (current && current !== boundary) {
    if (current instanceof HTMLElement && current.scrollTop > 0 && current.scrollHeight > current.clientHeight) {
      const overflowY = getComputedStyle(current).overflowY;
      if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
        return true;
      }
    }
    current = current.parentElement;
  }
  return false;
}
