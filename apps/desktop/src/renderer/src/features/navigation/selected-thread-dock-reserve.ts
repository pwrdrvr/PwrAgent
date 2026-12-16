/**
 * The strip the selected thread's dock takes at the edge of the list.
 *
 * While the dock is at the top, every header that sticks to the top of the
 * list sticks lower by this reserve (see `.has-selected-thread-dock-top` in
 * app.css). Anything that places a project at the top of the list has to
 * place it under the dock, at the reserve, or its own stuck header slides
 * down over the project's first rows. At the bottom it is the mirror image:
 * every divider that sticks to the bottom of the list sticks higher by the
 * same reserve (`.has-selected-thread-dock-bottom`), so the dock keeps the
 * list's own edge and the stuck dividers stack above it. `SelectedThreadDock`
 * sets the value; a sidebar pointer drag releases it before the first hit
 * test.
 */

import { SIDEBAR_REGION } from "./reveal-selected-thread-row";

/** On the lane region while the dock is at the top. */
export const TOP_DOCK_CLASS = "has-selected-thread-dock-top";
/** On the lane region while the dock is at the bottom. */
export const BOTTOM_DOCK_CLASS = "has-selected-thread-dock-bottom";
/** On the lane region: the card plus its plate, in px. */
export const DOCK_RESERVE_PROPERTY = "--selected-thread-dock-reserve";
/**
 * Dispatched on the lane region, synchronously, whenever the reserve the
 * headers stick under changes: the dock arriving at the top, leaving it, or
 * its card changing height. A scroll can make the dock arrive or leave, so
 * whatever placed a project by the old reserve has to place it again.
 */
export const TOP_DOCK_RESERVE_CHANGE_EVENT = "selected-thread-dock-reserve-change";
/** Lets the Project Index finish an already scheduled dock sample before it reads the reserve after layout. */
export const TOP_DOCK_RESERVE_SAMPLE_EVENT = "selected-thread-dock-reserve-sample";
/** The dock must be out of the hit-test path before a sidebar pointer drag measures its targets. */
export const THREAD_DOCK_DRAG_LIFT_EVENT = "selected-thread-dock-drag-lift";

/** The lane region `element` sits in, or is. */
export function topDockRegionOf(element: Element): HTMLElement | null {
  return element.closest<HTMLElement>(SIDEBAR_REGION);
}

function dockReserve(element: Element, edgeClass: string): number {
  const region = topDockRegionOf(element);
  if (!region?.classList.contains(edgeClass)) {
    return 0;
  }
  const reserve = Number.parseFloat(region.style.getPropertyValue(DOCK_RESERVE_PROPERTY));
  return Number.isFinite(reserve) && reserve > 0 ? reserve : 0;
}

/** How far below the list's top edge the stuck headers start, in px. */
export function topDockReserve(element: Element): number {
  return dockReserve(element, TOP_DOCK_CLASS);
}

/** How far above the list's bottom edge the stuck dividers end, in px. */
export function bottomDockReserve(element: Element): number {
  return dockReserve(element, BOTTOM_DOCK_CLASS);
}

/**
 * On the lane region while a pressed disclosure holds the list where it
 * followed the dock's arrival: the list's `scrollTop` at that hold.
 *
 * The dock judges the selected row as if it were not there (so a row at
 * the very start can never stay under it), and following its arrival can
 * scroll the row out from under the stuck headers by that measure. The dock
 * would then leave, with the control one reserve from where it was pressed.
 * So the dock stays while the list rests where the press held it; any
 * scroll, or the operator's next input, ends the hold.
 */
export const DOCK_HOLD_ATTRIBUTE = "data-selected-thread-dock-hold";

/** Keep the dock at its edge while the list rests at `scrollTop`. */
export function holdThreadDock(region: HTMLElement, scrollTop: number): void {
  region.setAttribute(DOCK_HOLD_ATTRIBUTE, String(scrollTop));
}

/** End a hold; the dock judges the row afresh. */
export function releaseThreadDockHold(region: HTMLElement): void {
  if (region.hasAttribute(DOCK_HOLD_ATTRIBUTE)) region.removeAttribute(DOCK_HOLD_ATTRIBUTE);
}

/** Whether a press holds the dock with the list resting at `scrollTop`. */
export function threadDockHeld(region: HTMLElement, scrollTop: number): boolean {
  const held = Number.parseFloat(region.getAttribute(DOCK_HOLD_ATTRIBUTE) ?? "");
  return Number.isFinite(held) && Math.abs(scrollTop - held) <= 1;
}

/** Release the sticky inset without reading layout. */
export function clearTopDockReserve(region: HTMLElement): void {
  if (topDockReserve(region) === 0) return;
  region.classList.remove(TOP_DOCK_CLASS);
  region.dispatchEvent(new Event(TOP_DOCK_RESERVE_CHANGE_EVENT));
}

export function dismissThreadDockForDrag(source: HTMLElement): void {
  const region = topDockRegionOf(source);
  if (!region) return;
  region.classList.remove(BOTTOM_DOCK_CLASS);
  clearTopDockReserve(region);
  region.dispatchEvent(new Event(THREAD_DOCK_DRAG_LIFT_EVENT));
}
