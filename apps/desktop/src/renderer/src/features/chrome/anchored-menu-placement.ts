/**
 * Where a menu opened from an anchor (a ⋮ button, a chip, a right-clicked
 * row) is placed in the viewport.
 *
 * A menu must never cover the control that opened it. It opens below the
 * anchor, flips above when it would run off the bottom, and — when the window
 * is too short for either — opens beside the anchor, the way a cascading
 * submenu does. Only when there is no room beside either does it fall back to
 * clamping into the viewport, which can overlap the anchor.
 */
export type AnchoredMenuRequest = {
  /** The menu's preferred left edge. */
  x: number;
  /** The menu's top edge when it opens below the anchor. */
  y: number;
  /** The anchor's top edge; a menu that flips above ends just over it. */
  anchorTop?: number;
  /**
   * The anchor's horizontal extent. A button trigger passes both so a menu
   * that fits neither below nor above can open beside the button. Without
   * them the anchor is the point `x` (a right-click cursor).
   */
  anchorLeft?: number;
  anchorRight?: number;
};

export type AnchoredMenuSize = { width: number; height: number };
export type AnchoredMenuViewport = { width: number; height: number };

export const ANCHORED_MENU_VIEWPORT_MARGIN = 8;
export const ANCHORED_MENU_TRIGGER_GAP = 4;

export function placeAnchoredMenu(
  request: AnchoredMenuRequest,
  menu: AnchoredMenuSize,
  viewport: AnchoredMenuViewport,
  fallbackWidth: number,
): { x: number; y: number } {
  const margin = ANCHORED_MENU_VIEWPORT_MARGIN;
  const gap = ANCHORED_MENU_TRIGGER_GAP;
  const menuWidth = menu.width || fallbackWidth;
  const menuHeight = menu.height;
  const maxX = viewport.width - menuWidth - margin;
  const maxY = viewport.height - menuHeight - margin;
  const clampX = (x: number): number => Math.max(margin, Math.min(x, maxX));
  const clampY = (y: number): number => Math.max(margin, Math.min(y, maxY));

  const belowTop = request.y;
  // An unmeasured menu (height 0) opens below; the caller re-places it once
  // it has a size.
  const fitsBelow = menuHeight <= 0 || belowTop + menuHeight + margin <= viewport.height;
  if (fitsBelow) {
    return { x: clampX(request.x), y: clampY(belowTop) };
  }

  const anchorTop = request.anchorTop ?? request.y;
  const aboveTop = request.anchorTop !== undefined
    ? request.anchorTop - menuHeight - gap
    : request.y - menuHeight - gap;
  if (aboveTop >= margin) {
    return { x: clampX(request.x), y: clampY(aboveTop) };
  }

  // Too tall for either side of the anchor: open beside it instead of
  // clamping over it.
  const anchorLeft = request.anchorLeft ?? request.x;
  const anchorRight = request.anchorRight ?? request.x;
  const besideY = clampY(anchorTop);
  const endX = anchorRight + gap;
  if (endX + menuWidth + margin <= viewport.width) {
    return { x: endX, y: besideY };
  }
  const startX = anchorLeft - gap - menuWidth;
  if (startX >= margin) {
    return { x: startX, y: besideY };
  }

  // No room anywhere clear of the anchor: keep the menu on screen.
  return { x: clampX(request.x), y: clampY(aboveTop) };
}
