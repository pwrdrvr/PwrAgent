/** Distance a submenu keeps from the window edges. */
export const FLYOUT_WINDOW_MARGIN = 8;
/** Gap between the parent menu's edge and its submenu. */
export const FLYOUT_GAP = 2;
/**
 * How far the submenu's top sits above its row (or its bottom below it, for
 * `align: "end"`), so its first or last row lines up with the row that opened
 * it (the menu's own padding).
 */
export const FLYOUT_ROW_ALIGN = 4;

export type FlyoutBox = { left: number; right: number; top: number; bottom: number };

/**
 * Where a submenu opened from a row of `menu` goes: right of the whole menu,
 * else left of it, with its first row level with `row` (its last row, for
 * `align: "end"`), slid up or down to stay inside the window. Only when
 * neither side has room does it fall back to the side with more room, clamped
 * into the window, which may overlap the menu.
 */
export function placeMenuFlyout(params: {
  menu: FlyoutBox;
  row: FlyoutBox;
  width: number;
  height: number;
  viewport: { width: number; height: number };
  /** Which of its rows lines up with `row`: the first (the default) or the last. */
  align?: "start" | "end";
}): { left: number; top: number } {
  const { menu, row, width, height, viewport } = params;
  const minLeft = FLYOUT_WINDOW_MARGIN;
  const maxRight = viewport.width - FLYOUT_WINDOW_MARGIN;
  const minTop = FLYOUT_WINDOW_MARGIN;
  const maxBottom = viewport.height - FLYOUT_WINDOW_MARGIN;

  const rightSide = menu.right + FLYOUT_GAP;
  const leftSide = menu.left - FLYOUT_GAP - width;
  let left: number;
  if (rightSide + width <= maxRight) {
    left = rightSide;
  } else if (leftSide >= minLeft) {
    left = leftSide;
  } else {
    const roomRight = maxRight - rightSide;
    const roomLeft = menu.left - FLYOUT_GAP - minLeft;
    left = roomRight >= roomLeft ? rightSide : leftSide;
    left = Math.max(minLeft, Math.min(left, maxRight - width));
  }

  const preferredTop = params.align === "end"
    ? row.bottom + FLYOUT_ROW_ALIGN - height
    : row.top - FLYOUT_ROW_ALIGN;
  const top = Math.max(minTop, Math.min(preferredTop, maxBottom - height));
  return { left, top };
}
