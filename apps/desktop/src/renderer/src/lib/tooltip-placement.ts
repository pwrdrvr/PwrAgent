/** Gap between a tooltip and its placement anchor. */
export const TOOLTIP_GAP = 10;

/** The margin a portalled tooltip keeps from each edge of the viewport. */
export const TOOLTIP_VIEWPORT_PADDING = 12;

export type TooltipRect = {
  top: number;
  bottom: number;
  left: number;
  right: number;
};

/**
 * Where an anchored tooltip goes: above its target, else below, else beside
 * it, and only when none of those fits, clamped into the bounds. A hover card
 * describes its target, so covering the target is the last resort, not the
 * fallback for a card taller than the room above and below.
 */
export function anchoredTooltipPosition(params: {
  target: TooltipRect;
  width: number;
  height: number;
  /** The area the tooltip may occupy: the viewport, less padding and any
   *  title-bar floor, narrowed by a caller's horizontal bounds. */
  bounds: TooltipRect;
}): { left: number; top: number } {
  const { target, width, height, bounds } = params;
  const maxLeft = Math.max(bounds.left, bounds.right - width);
  const centerLeft = Math.min(
    maxLeft,
    Math.max(bounds.left, (target.left + target.right) / 2 - width / 2),
  );
  const aboveTop = target.top - height - TOOLTIP_GAP;
  const belowTop = target.bottom + TOOLTIP_GAP;
  if (aboveTop >= bounds.top) {
    return { left: centerLeft, top: aboveTop };
  }
  if (belowTop + height <= bounds.bottom) {
    return { left: centerLeft, top: belowTop };
  }
  // Beside the target, level with its top and slid up or down to stay in
  // bounds. A sidebar chip has the whole window to its right.
  const besideTop = Math.max(
    bounds.top,
    Math.min(target.top, bounds.bottom - height),
  );
  const rightLeft = target.right + TOOLTIP_GAP;
  if (rightLeft + width <= bounds.right) {
    return { left: rightLeft, top: besideTop };
  }
  const leftLeft = target.left - TOOLTIP_GAP - width;
  if (leftLeft >= bounds.left) {
    return { left: leftLeft, top: besideTop };
  }
  const availableAbove = Math.max(0, target.top - TOOLTIP_GAP - bounds.top);
  const availableBelow = Math.max(0, bounds.bottom - target.bottom - TOOLTIP_GAP);
  const preferredTop = availableAbove >= availableBelow ? aboveTop : belowTop;
  const maximumTop = Math.max(bounds.top, bounds.bottom - height);
  return {
    left: centerLeft,
    top: Math.min(maximumTop, Math.max(bounds.top, preferredTop)),
  };
}

/**
 * Under the target, its left edge lined up with the target's and slid back
 * inside the bounds: a card that belongs to one of a row of tabs, opening
 * under that tab rather than centred on it. Only when it does not fit below
 * does it take `anchoredTooltipPosition`'s answer.
 */
export function belowTooltipPosition(params: {
  target: TooltipRect;
  width: number;
  height: number;
  bounds: TooltipRect;
}): { left: number; top: number } {
  const { target, width, height, bounds } = params;
  const top = target.bottom + TOOLTIP_GAP;
  if (top + height > bounds.bottom) return anchoredTooltipPosition(params);
  const maxLeft = Math.max(bounds.left, bounds.right - width);
  return { left: Math.min(maxLeft, Math.max(bounds.left, target.left)), top };
}

/**
 * The transparent strip an enterable card lays over the gap to its trigger,
 * in the card's own coordinates (its top-left corner is 0, 0).
 *
 * A grace period alone does not get a pointer across that gap: whatever
 * sits under it can claim the pointer first. In the sidebar that is another
 * card trigger — a project index row lies right under the Attention tab —
 * and entering one closes the open card at once (`HoverCardBridge`). Filling
 * the gap with part of the card means the pointer leaves the trigger
 * straight into the card. The strip spans both boxes on the other axis, so a
 * diagonal move from any point of the trigger's facing edge to any point of
 * the card's stays on it. Undefined when the boxes touch or overlap and
 * there is no gap to fill.
 */
export function tooltipBridgeRect(
  target: TooltipRect,
  card: TooltipRect,
): { left: number; top: number; width: number; height: number } | undefined {
  const spanLeft = Math.min(target.left, card.left) - card.left;
  const spanWidth = Math.max(target.right, card.right) - Math.min(target.left, card.left);
  const spanTop = Math.min(target.top, card.top) - card.top;
  const spanHeight = Math.max(target.bottom, card.bottom) - Math.min(target.top, card.top);
  if (card.top > target.bottom) {
    return { left: spanLeft, top: target.bottom - card.top, width: spanWidth, height: card.top - target.bottom };
  }
  if (card.bottom < target.top) {
    return { left: spanLeft, top: card.bottom - card.top, width: spanWidth, height: target.top - card.bottom };
  }
  if (card.left > target.right) {
    return { left: target.right - card.left, top: spanTop, width: card.left - target.right, height: spanHeight };
  }
  if (card.right < target.left) {
    return { left: card.right - card.left, top: spanTop, width: target.left - card.right, height: spanHeight };
  }
  return undefined;
}

/**
 * The horizontal room a tooltip is placed in: a caller's bounds, if any,
 * inside the viewport less its padding.
 */
export function tooltipHorizontalRange(
  bounds: { left: number; right: number } | undefined,
  viewportWidth: number,
): { left: number; right: number } {
  const left = Math.max(
    TOOLTIP_VIEWPORT_PADDING,
    bounds?.left ?? TOOLTIP_VIEWPORT_PADDING,
  );
  const right = Math.max(
    left,
    Math.min(
      viewportWidth - TOOLTIP_VIEWPORT_PADDING,
      bounds?.right ?? viewportWidth - TOOLTIP_VIEWPORT_PADDING,
    ),
  );
  return { left, right };
}

/**
 * The width cap a caller's bounds put on a tooltip
 * (`--viewport-tooltip-bounds-width`): the room it is placed in, not the raw
 * bounds. Bounds that reach into the viewport's padding leave less room than
 * their width, and a tooltip capped to that width ran past them.
 */
export function tooltipBoundsWidth(
  bounds: { left: number; right: number },
  viewportWidth: number,
): number {
  const range = tooltipHorizontalRange(bounds, viewportWidth);
  return range.right - range.left;
}

/**
 * Where a beside tooltip goes: right of the anchor, else left of it, level
 * with `targetTop`; else below the anchor, else above it. Only when none of
 * those fits does it fall back to clamping, which may cover the anchor.
 */
export function besideTooltipPosition(params: {
  anchor: TooltipRect;
  targetTop: number;
  width: number;
  height: number;
  /** The area the tooltip may occupy. */
  bounds: TooltipRect;
}): { top: number; left: number } {
  const { anchor, width, height, bounds } = params;
  const minLeft = bounds.left;
  const viewportTop = bounds.top;
  const maxLeft = Math.max(minLeft, bounds.right - width);
  const maxTop = Math.max(viewportTop, bounds.bottom - height);
  const besideTop = Math.max(viewportTop, Math.min(params.targetTop, maxTop));
  const right = anchor.right + TOOLTIP_GAP;
  if (right <= maxLeft) {
    return { top: besideTop, left: right };
  }
  const leftSide = anchor.left - TOOLTIP_GAP - width;
  if (leftSide >= minLeft) {
    return { top: besideTop, left: leftSide };
  }
  const alignedLeft = Math.max(minLeft, Math.min(anchor.left, maxLeft));
  const below = anchor.bottom + TOOLTIP_GAP;
  if (below <= maxTop) {
    return { top: below, left: alignedLeft };
  }
  const above = anchor.top - TOOLTIP_GAP - height;
  if (above >= viewportTop) {
    return { top: above, left: alignedLeft };
  }
  return { top: besideTop, left: Math.min(maxLeft, Math.max(minLeft, leftSide)) };
}
