/**
 * Roving focus for a composite widget (WAI-ARIA tablist, radiogroup): one
 * member holds tabIndex 0, and the arrow keys move it, wrapping at either
 * end. Home and End go to the first and last member.
 *
 * Horizontal widgets answer Left/Right, vertical ones Up/Down, and `both`
 * (a radiogroup) answers all four. Returns the index to move to, or
 * undefined when the key is not one the widget handles, so the caller leaves
 * the event alone.
 */
export type RovingOrientation = "horizontal" | "vertical" | "both";

export function nextRovingIndex(
  current: number,
  count: number,
  key: string,
  orientation: RovingOrientation = "horizontal",
): number | undefined {
  if (count <= 0) return undefined;
  const from = current >= 0 && current < count ? current : 0;
  const horizontal = orientation !== "vertical";
  const vertical = orientation !== "horizontal";
  if ((horizontal && key === "ArrowRight") || (vertical && key === "ArrowDown")) return (from + 1) % count;
  if ((horizontal && key === "ArrowLeft") || (vertical && key === "ArrowUp")) return (from - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return undefined;
}
