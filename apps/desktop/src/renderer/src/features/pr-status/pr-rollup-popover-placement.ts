export const POPOVER_GAP = 6;
export const VIEWPORT_MARGIN = 8;
/** The list's tallest size, as `.pr-rollup-popover` caps it. */
export const POPOVER_MAX_HEIGHT = 320;

/**
 * Place the rollup's PR list against its chip in viewport coordinates.
 *
 * Below the chip, right edges aligned. It flips above only when it does not
 * fit below and the room above is larger. A list that fits neither way takes
 * the larger side and scrolls, so it never slides over the chip that opened it.
 */
export function placeRollupPopover(input: {
  chip: { top: number; bottom: number; right: number };
  width: number;
  /** The popover's full content height, before any cap. */
  contentHeight: number;
  viewport: { width: number; height: number };
}): { top: number; left: number; maxHeight: number } {
  const { chip, width, viewport } = input;
  const left = Math.min(
    Math.max(VIEWPORT_MARGIN, chip.right - width),
    viewport.width - width - VIEWPORT_MARGIN,
  );
  const below = viewport.height - VIEWPORT_MARGIN - chip.bottom - POPOVER_GAP;
  const above = chip.top - POPOVER_GAP - VIEWPORT_MARGIN;
  const wanted = Math.min(input.contentHeight, POPOVER_MAX_HEIGHT);
  const flipped = wanted > below && above > below;
  const maxHeight = Math.max(0, Math.min(POPOVER_MAX_HEIGHT, flipped ? above : below));
  const top = flipped
    ? chip.top - POPOVER_GAP - Math.min(wanted, maxHeight)
    : chip.bottom + POPOVER_GAP;
  return { top, left, maxHeight };
}

/**
 * Place the list beside the sidebar region its chip is in, as the sidebar's
 * thread and PR cards open: past the region's right edge, else its left,
 * level with the chip. Undefined when neither side has room, so the caller
 * falls back to `placeRollupPopover`.
 *
 * Beside the region, the list covers none of the rows: the pointer reaches it
 * across the chip's own row, and the thread card, which opens in the same
 * place, never shows with it.
 */
export function placeRollupPopoverBeside(input: {
  /** The region's box: the sidebar, or the project index lane. */
  region: { left: number; right: number };
  chip: { top: number };
  width: number;
  /** The popover's full content height, before any cap. */
  contentHeight: number;
  gap: number;
  /** `top` is where portalled layers may start (below a custom title bar). */
  viewport: { top: number; width: number; height: number };
}): { top: number; left: number; maxHeight: number } | undefined {
  const { region, chip, width, gap, viewport } = input;
  const minTop = viewport.top + VIEWPORT_MARGIN;
  const maxBottom = viewport.height - VIEWPORT_MARGIN;
  const fits = (left: number): boolean =>
    left >= VIEWPORT_MARGIN && left + width <= viewport.width - VIEWPORT_MARGIN;
  const right = region.right + gap;
  const leftSide = region.left - gap - width;
  const left = fits(right) ? right : fits(leftSide) ? leftSide : undefined;
  if (left === undefined) return undefined;
  const maxHeight = Math.max(0, Math.min(POPOVER_MAX_HEIGHT, maxBottom - minTop));
  const height = Math.min(input.contentHeight, maxHeight);
  const top = Math.max(minTop, Math.min(chip.top, maxBottom - height));
  return { top, left, maxHeight };
}
