import { useLayoutEffect, type RefObject } from "react";

/**
 * How the Factory view bar arranges its three parts.
 *
 * - `inline`: scope | centred view tabs | right cluster, on one 44px row.
 * - `stacked`: scope and the right cluster on row one, the tabs on row two.
 * - `split`: scope, then the right cluster (wrapping), then the tabs.
 *
 * The stylesheet picks a minimum layout from the window width alone, so the
 * bar does not jump while its contents change. This module adds the guarantee
 * width breakpoints cannot give: when what the bar holds right now (a fleet
 * strip lighting every segment, say) does not fit that layout, it moves to
 * the next one instead of letting one part paint over another.
 */
export type FactoryViewBarLayout = "inline" | "stacked" | "split";

const LAYOUT_RANK: Record<FactoryViewBarLayout, number> = { inline: 0, stacked: 1, split: 2 };

export interface FactoryViewBarMeasurements {
  /** The bar's width inside its horizontal padding. */
  contentWidth: number;
  /** The narrowest the scope trigger may become and still name the scope. */
  scopeMinWidth: number;
  tabsWidth: number;
  /** The right cluster's children laid end to end, with their gaps. */
  rightWidth: number;
  inlineGap: number;
  stackedGap: number;
  /** The layout the stylesheet's width breakpoints chose. */
  minimum: FactoryViewBarLayout;
}

export function resolveFactoryViewBarLayout(input: FactoryViewBarMeasurements): FactoryViewBarLayout {
  const inlineWidth = input.scopeMinWidth + input.inlineGap + input.tabsWidth + input.inlineGap + input.rightWidth;
  const stackedWidth = input.scopeMinWidth + input.stackedGap + input.rightWidth;
  // Start at the stylesheet's minimum and take the first layout whose row
  // fits, so a layout the breakpoints force is still checked against its own
  // width rather than inheriting an earlier layout's fit.
  const minimumRank = LAYOUT_RANK[input.minimum];
  if (minimumRank <= LAYOUT_RANK.inline && inlineWidth <= input.contentWidth) return "inline";
  if (minimumRank <= LAYOUT_RANK.stacked && stackedWidth <= input.contentWidth) return "stacked";
  return "split";
}

function parseLayout(value: string): FactoryViewBarLayout {
  const trimmed = value.trim();
  return trimmed === "stacked" || trimmed === "split" ? trimmed : "inline";
}

/**
 * Reads the bar's geometry. Every width it sums belongs to an element that
 * keeps its natural size in all three layouts (the tabs, and the right
 * cluster's children, which never shrink), so the answer does not depend on
 * the layout currently applied and cannot oscillate.
 */
export function measureFactoryViewBar(bar: HTMLElement): FactoryViewBarMeasurements | null {
  const style = getComputedStyle(bar);
  const px = (value: string) => Number.parseFloat(value) || 0;
  const contentWidth = bar.clientWidth - px(style.paddingLeft) - px(style.paddingRight);
  if (!(contentWidth > 0)) return null;
  const tabs = bar.querySelector<HTMLElement>(":scope > .factory-segmented");
  const right = bar.querySelector<HTMLElement>(":scope > .factory-viewbar__right");
  const rightChildren = right
    ? [...right.children].map((child) => child.getBoundingClientRect().width).filter((width) => width > 0)
    : [];
  const rightGap = right ? px(getComputedStyle(right).columnGap) : 0;
  const rightWidth = rightChildren.reduce((sum, width) => sum + width, 0)
    + rightGap * Math.max(0, rightChildren.length - 1);
  return {
    contentWidth,
    scopeMinWidth: px(style.getPropertyValue("--factory-viewbar-scope-min")),
    tabsWidth: tabs?.getBoundingClientRect().width ?? 0,
    rightWidth,
    inlineGap: px(style.getPropertyValue("--factory-viewbar-inline-gap")),
    stackedGap: px(style.getPropertyValue("--factory-viewbar-stacked-gap")),
    minimum: parseLayout(style.getPropertyValue("--factory-viewbar-layout")),
  };
}

/**
 * Keeps `data-layout` on the bar equal to the layout its contents fit.
 *
 * It observes the bar's container (width) and the tabs and right-cluster
 * children (content), never the bar itself: the bar's height changes with
 * the layout it is given, which would feed straight back into the observer.
 * The attribute is written directly from the observer callback, which runs
 * after layout and before paint, so the corrected layout is the first one
 * drawn.
 */
export function useFactoryViewBarLayout(barRef: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const measured = measureFactoryViewBar(bar);
      if (!measured) return;
      const next = resolveFactoryViewBarLayout(measured);
      if (bar.dataset.layout !== next) bar.dataset.layout = next;
    };
    const resize = new ResizeObserver(update);
    const observeParts = () => {
      resize.disconnect();
      if (bar.parentElement) resize.observe(bar.parentElement);
      for (const part of bar.querySelectorAll(":scope > .factory-segmented, :scope > .factory-viewbar__right > *")) {
        resize.observe(part);
      }
    };
    observeParts();
    const right = bar.querySelector(":scope > .factory-viewbar__right");
    const children = new MutationObserver(() => {
      observeParts();
      update();
    });
    if (right) children.observe(right, { childList: true });
    update();
    return () => {
      resize.disconnect();
      children.disconnect();
    };
  }, [barRef]);
}
