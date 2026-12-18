import fc from "fast-check";

/**
 * Stacking and cell-containment rules for scrolled Markdown tables and
 * transcript containers holding interactive inline Markdown elements.
 *
 * - S1: An unpinned table cell's inline content (inline code at rest/hover/
 *   focus/copied, its `::before`/`::after` copy chrome, file chips, PR chips,
 *   and inline image cues/fades) must stack strictly below the table's
 *   horizontal scroll-edge fades (`::before`/`::after`), pinned first column
 *   (`td:first-child`), sticky header (`thead th`), and pinned header corner
 *   (`thead th:first-child`). When column 0 is pinned and scrolled over
 *   column 2, hit-testing inside `td:first-child` must hit `td:first-child`,
 *   never the scrolled-under cell content.
 * - S2: Inside the sticky header row, unpinned `th:not(:first-child)` content
 *   must stack strictly below the pinned header corner `th:first-child` in
 *   every sticky mode (`scroll-ancestor`, `native`, `none`).
 * - S3: A long unbroken inline code string inside a prose/label table cell
 *   must wrap within its cell's horizontal bounds and remain visibly sized.
 * - S4: Within a single paragraph or cell, a hovered/keyboard-focused/copied
 *   inline code span must still stack above an adjacent resting sibling inline
 *   code span so its copy badge and focus indicator stay legible (PR #4768).
 * - S5: Interactive Markdown inside a To-dos rail card or a command output
 *   pane must stack strictly below the panel's sticky headings and the pane's
 *   sticky overflow fades, and hit-testing over sticky headings must hit the
 *   heading rather than scrolled-under card content.
 */

export type TableStickyModeOption = "scroll-ancestor" | "native" | "none";
export type TableDirectionOption = "ltr" | "rtl";
export type CellContentKind =
  | "inline-code"
  | "long-inline-code"
  | "cropped-image";
export type InlineInteractionState = "rest" | "hover" | "keyboard-focus" | "copied";

export type TableStackingScenario = {
  contentKind: CellContentKind;
  direction: TableDirectionOption;
  interaction: InlineInteractionState;
  pinnedFirstColumn: boolean;
  stickyMode: TableStickyModeOption;
};

export type StackingLayerInfo = {
  /**
   * Effective stacking order layer within the common stacking context root:
   * - `-0.5`: normal-flow non-positioned element
   * - `0`: positioned with `z-index: auto` or isolated stacking context with `z-index: auto`
   * - integer `z`: explicit `z-index` on the outermost stacking context (or positioned leaf)
   */
  layer: number;
  /**
   * Relative DOM order comparison against the reference overlay inside the
   * common stacking context: `1` means target paints AFTER overlay on a tie,
   * `-1` means target paints BEFORE overlay on a tie, `0` means same node.
   */
  domTieBreaker: -1 | 0 | 1;
  label: string;
};

export type StackingComparison = {
  overlay: StackingLayerInfo;
  target: StackingLayerInfo;
  /** True when CSS painting order draws `target` on top of `overlay`. */
  targetPaintsOverOverlay: boolean;
};

export type TableStackingMeasurement = {
  /** Hit-test inside pinned `td:first-child` at the actual overlap with col 2 target. */
  pinnedTdHitOk: boolean | null;
  pinnedTdHitTag: string | null;
  /** Horizontal overlap in px between pinned `td:first-child` and `primaryTarget`. */
  pinnedTdOverlapPx: number | null;
  /** Effective stacking layer of `primaryTarget` inside `.thread-markdown__table-wrap`. */
  primaryTargetLayer: number;
  /** Whether the requested interaction state (`:hover` / `:focus-visible` / `data-copied`) matched on `primaryTarget`. */
  primaryTargetStateActive: boolean;
  /** Hit-test inside sticky `thead th` at the overlap with scrolled body row. */
  stickyHeaderHitOk: boolean | null;
  stickyHeaderHitTag: string | null;
  /** Paint-order comparisons against table chrome inside `.thread-markdown__table-wrap`. */
  comparisons: StackingComparison[];
  /** Bounding check for the cell target within its owning `td`. */
  cellBounds: {
    cellLeft: number;
    cellRight: number;
    targetHeight: number;
    targetLeft: number;
    targetRight: number;
    targetWidth: number;
  } | null;
  /** Sibling inline code elevation check (PR #4768 preservation). */
  siblingElevation: {
    activeLayer: number;
    restingLayer: number;
  } | null;
};

export type OuterStickyMeasurement = {
  comparisons: StackingComparison[];
  groupHeadingHitOk: boolean;
  groupHeadingHitTag: string | null;
  groupOverlapAreaPx: number;
  threadHeadingHitOk: boolean;
  threadHeadingHitTag: string | null;
  threadOverlapAreaPx: number;
};

export const regressionTableStackingScenarios: Array<{
  name: string;
  scenario: TableStackingScenario;
}> = [
  // Reported bug: hovering a long inline code path in column 2 after scrolling
  // horizontally under pinned column 0 painted the code span over column 0.
  {
    name: "hovered inline code in scrolled-under column 2 stays below pinned column 0 (LTR)",
    scenario: {
      contentKind: "long-inline-code",
      direction: "ltr",
      interaction: "hover",
      pinnedFirstColumn: true,
      stickyMode: "scroll-ancestor",
    },
  },
  // Same z-index: 2 rule fires on keyboard Tab focus.
  {
    name: "keyboard-focused inline code stays below pinned column 0",
    scenario: {
      contentKind: "inline-code",
      direction: "ltr",
      interaction: "keyboard-focus",
      pinnedFirstColumn: true,
      stickyMode: "scroll-ancestor",
    },
  },
  // Same z-index: 2 rule fires for 1.4s after clicking to copy.
  {
    name: "copied inline code stays below pinned column 0",
    scenario: {
      contentKind: "inline-code",
      direction: "ltr",
      interaction: "copied",
      pinnedFirstColumn: true,
      stickyMode: "scroll-ancestor",
    },
  },
  // Even at rest (no hover), unisolated `::before` (z-index: 2) escaped into
  // `.thread-markdown__table-wrap` and tied `td:first-child` (z-index: 2).
  {
    name: "resting inline code copy pseudo-elements stay isolated below pinned column 0",
    scenario: {
      contentKind: "inline-code",
      direction: "ltr",
      interaction: "rest",
      pinnedFirstColumn: true,
      stickyMode: "scroll-ancestor",
    },
  },
  // RTL pinned first column sits at the visual right edge (`inset-inline-start: 0`).
  {
    name: "hovered inline code stays below pinned column 0 in RTL",
    scenario: {
      contentKind: "long-inline-code",
      direction: "rtl",
      interaction: "hover",
      pinnedFirstColumn: true,
      stickyMode: "scroll-ancestor",
    },
  },
  // Table viewer modal uses native CSS sticky headers alongside pinned col 0.
  {
    name: "hovered inline code stays below pinned column 0 in native sticky mode",
    scenario: {
      contentKind: "long-inline-code",
      direction: "ltr",
      interaction: "hover",
      pinnedFirstColumn: true,
      stickyMode: "native",
    },
  },
  // With column 0 unpinned, the horizontal scroll-edge fades (`::before`/`::after`)
  // must still paint over hovered inline code rather than behind it.
  {
    name: "hovered inline code stays below horizontal scroll-edge fades when unpinned",
    scenario: {
      contentKind: "long-inline-code",
      direction: "ltr",
      interaction: "hover",
      pinnedFirstColumn: false,
      stickyMode: "scroll-ancestor",
    },
  },
  // Cropped inline images inside a table cell have `.transcript-image__cue`
  // (`z-index: 2`) and `.transcript-image__fade` (`z-index: 1`) which escaped
  // an unisolated `.transcript-message__image-button`.
  {
    name: "cropped inline image overlays stay isolated below pinned column 0 and scroll fades",
    scenario: {
      contentKind: "cropped-image",
      direction: "ltr",
      interaction: "rest",
      pinnedFirstColumn: true,
      stickyMode: "scroll-ancestor",
    },
  },
  // Non-sticky table header (`stickyMode: "none"`) with pinned column 0.
  {
    name: "hovered inline code stays below pinned column 0 and scroll fades with stickyMode none",
    scenario: {
      contentKind: "inline-code",
      direction: "ltr",
      interaction: "hover",
      pinnedFirstColumn: true,
      stickyMode: "none",
    },
  },
];

export const tableStackingScenario: fc.Arbitrary<TableStackingScenario> = fc.record({
  contentKind: fc.constantFrom<CellContentKind>(
    "inline-code",
    "long-inline-code",
    "cropped-image",
  ),
  direction: fc.constantFrom<TableDirectionOption>("ltr", "rtl"),
  interaction: fc.constantFrom<InlineInteractionState>(
    "rest",
    "hover",
    "keyboard-focus",
    "copied",
  ),
  pinnedFirstColumn: fc.boolean(),
  stickyMode: fc.constantFrom<TableStickyModeOption>(
    "scroll-ancestor",
    "native",
    "none",
  ),
});

export function tableStackingViolations(
  scenario: TableStackingScenario,
  measured: TableStackingMeasurement,
): string[] {
  const violations: string[] = [];

  if (scenario.interaction !== "rest" && scenario.contentKind !== "cropped-image") {
    if (!measured.primaryTargetStateActive) {
      violations.push(
        `S1(active-state): primaryTarget did not match ${scenario.interaction} state `
        + `under ${JSON.stringify(scenario)}.`,
      );
    }
    if (measured.primaryTargetLayer <= 0) {
      violations.push(
        `S1(active-layer): active inline code remained at layer=${measured.primaryTargetLayer} (expected > 0) `
        + `under ${JSON.stringify(scenario)}.`,
      );
    }
  }

  if (scenario.pinnedFirstColumn) {
    if (measured.pinnedTdOverlapPx === null || measured.pinnedTdOverlapPx <= 4) {
      violations.push(
        `S1(overlap-setup): primaryTarget overlapped pinned td:first-child by only ${measured.pinnedTdOverlapPx ?? 0}px `
        + `(expected > 4px) under ${JSON.stringify(scenario)}.`,
      );
    }
    if (measured.pinnedTdHitOk === false) {
      violations.push(
        `S1(hit-test): pinned td:first-child was occluded by ${measured.pinnedTdHitTag ?? "unknown"} `
        + `under ${JSON.stringify(scenario)}.`,
      );
    }
  }

  if (scenario.stickyMode !== "none" && measured.stickyHeaderHitOk === false) {
    violations.push(
      `S1(sticky-header hit-test): sticky thead th was occluded by ${measured.stickyHeaderHitTag ?? "unknown"} `
      + `under ${JSON.stringify(scenario)}.`,
    );
  }

  for (const comparison of measured.comparisons) {
    if (comparison.targetPaintsOverOverlay) {
      violations.push(
        `S1/S2(paint-order): ${comparison.target.label} (layer=${comparison.target.layer}, tie=${comparison.target.domTieBreaker}) `
        + `paints over ${comparison.overlay.label} (layer=${comparison.overlay.layer}) `
        + `under ${JSON.stringify(scenario)}.`,
      );
    }
  }

  if (measured.cellBounds) {
    const { cellLeft, cellRight, targetLeft, targetRight, targetWidth, targetHeight } = measured.cellBounds;
    if (targetWidth <= 0 || targetHeight <= 0) {
      violations.push(
        `S3(visibility): cell target collapsed to ${targetWidth}x${targetHeight} `
        + `under ${JSON.stringify(scenario)}.`,
      );
    }
    if (targetLeft < cellLeft - 1.5 || targetRight > cellRight + 1.5) {
      violations.push(
        `S3(cell-bounds): target [${targetLeft.toFixed(1)}, ${targetRight.toFixed(1)}] `
        + `overflowed cell [${cellLeft.toFixed(1)}, ${cellRight.toFixed(1)}] `
        + `under ${JSON.stringify(scenario)}.`,
      );
    }
  }

  if (
    measured.siblingElevation
    && scenario.interaction !== "rest"
    && scenario.contentKind !== "cropped-image"
    && measured.siblingElevation.activeLayer <= measured.siblingElevation.restingLayer
  ) {
    violations.push(
      `S4(sibling-elevation): active inline code (layer=${measured.siblingElevation.activeLayer}) `
      + `must paint above resting sibling inline code (layer=${measured.siblingElevation.restingLayer}) `
      + `under ${JSON.stringify(scenario)}.`,
    );
  }

  return violations;
}

export function outerStickyViolations(measured: OuterStickyMeasurement): string[] {
  const violations: string[] = [];
  if (measured.groupOverlapAreaPx <= 4) {
    violations.push(
      `S5(todos group overlap): todoInline did not overlap sticky .thread-todos-panel__group-title (area=${measured.groupOverlapAreaPx}px^2).`,
    );
  }
  if (!measured.groupHeadingHitOk) {
    violations.push(
      `S5(todos group heading hit-test): sticky .thread-todos-panel__group-title was occluded by ${measured.groupHeadingHitTag ?? "unknown"}.`,
    );
  }
  if (measured.threadOverlapAreaPx <= 4) {
    violations.push(
      `S5(todos thread overlap): todoInline did not overlap sticky .thread-todos-panel__thread-title (area=${measured.threadOverlapAreaPx}px^2).`,
    );
  }
  if (!measured.threadHeadingHitOk) {
    violations.push(
      `S5(todos thread heading hit-test): sticky .thread-todos-panel__thread-title was occluded by ${measured.threadHeadingHitTag ?? "unknown"}.`,
    );
  }
  for (const comparison of measured.comparisons) {
    if (comparison.targetPaintsOverOverlay) {
      violations.push(
        `S5(paint-order): ${comparison.target.label} (layer=${comparison.target.layer}, tie=${comparison.target.domTieBreaker}) `
        + `paints over ${comparison.overlay.label} (layer=${comparison.overlay.layer}).`,
      );
    }
  }
  return violations;
}
