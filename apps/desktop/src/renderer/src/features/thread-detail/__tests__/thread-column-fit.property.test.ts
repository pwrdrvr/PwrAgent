import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  chooseColumnFit,
  columnFitFloor,
  columnFitOrder,
  COLUMN_FIT_FLOOR_LINES,
  COLUMN_FIT_TERMINAL_MIN,
  NO_COLUMN_FIT,
  type ColumnFit,
  type ColumnFitFocus,
  type ColumnFitMeasurement,
} from "../thread-column-fit";

/**
 * A model of `.thread-view__primary` as app.css lays it out. The transcript
 * (`flex: 1 1 0`, `min-height: 0`) takes what the composer and the terminal
 * leave. When they do not fit, the transcript is already at 0 and flexbox
 * shrinks the composer (`flex: 0 1 auto`, `min-height: 0`) and the terminal
 * (`flex: 0 1 auto`, `min-height: 140px`) in proportion to their sizes, so
 * height the terminal gives up goes to the squeezed composer before the
 * transcript sees any of it. Each step takes a fixed amount off the
 * composer; the terminal step caps the terminal.
 */
type Column = {
  available: number;
  composer: number;
  tray: number;
  draft: number;
  peek: number;
  terminal: number;
};

function paint(column: Column, fit: ColumnFit): ColumnFitMeasurement {
  let composer = column.composer;
  if (fit.steps.includes("tray")) composer -= column.tray;
  if (fit.steps.includes("draft")) composer -= column.draft;
  if (fit.steps.includes("peek")) composer -= column.peek;
  const terminal = Math.max(COLUMN_FIT_TERMINAL_MIN, Math.min(column.terminal, fit.terminalCap ?? Infinity));
  const overflow = composer + terminal - column.available;
  if (overflow <= 0) return { transcript: -overflow, terminal };
  // Shrink by flex basis, holding the terminal at its minimum.
  const terminalShrink = Math.min(terminal - COLUMN_FIT_TERMINAL_MIN, overflow * terminal / (composer + terminal));
  return { transcript: 0, terminal: terminal - terminalShrink };
}

const columnArb = fc.record({
  available: fc.integer({ min: 300, max: 1400 }),
  composerBase: fc.integer({ min: 90, max: 200 }),
  tray: fc.oneof(fc.constant(0), fc.integer({ min: 20, max: 250 })),
  draft: fc.oneof(fc.constant(0), fc.integer({ min: 10, max: 160 })),
  terminal: fc.integer({ min: COLUMN_FIT_TERMINAL_MIN, max: 560 }),
}).map(({ available, composerBase, tray, draft, terminal }): Column => {
  // The peek folds what the draft step leaves of the draft, plus the tray's
  // strip, so it always takes something once there is a draft to fold.
  const peek = draft + 40;
  return { available, composer: composerBase + tray + draft + peek, tray, draft, peek, terminal };
});
const focusArb = fc.constantFrom<ColumnFitFocus>("composer", "terminal", "other");
const lineHeightArb = fc.constantFrom(19.2, 20.8, 22.4, 24, 25.6);

function choose(column: Column, focus: ColumnFitFocus, lineHeight: number, current = NO_COLUMN_FIT) {
  const floor = columnFitFloor(column.available, lineHeight);
  let probes = 0;
  const fit = chooseColumnFit({
    probe: (candidate) => {
      probes += 1;
      return paint(column, candidate);
    },
    floor,
    focus,
    current,
    hysteresis: lineHeight,
    terminalPreferred: column.terminal,
  });
  return { fit, floor, probes };
}

/** Every fit the chooser may pick from, least intrusive first. */
function reachable(column: Column, focus: ColumnFitFocus) {
  const order = columnFitOrder(focus);
  return Array.from({ length: order.length + 1 }, (_, count) => {
    const steps = order.slice(0, count);
    // The most the terminal step can give: down to the terminal's minimum.
    const terminalCap = steps.includes("terminal") ? COLUMN_FIT_TERMINAL_MIN : undefined;
    return { count, transcript: paint(column, { steps, terminalCap }).transcript };
  });
}

describe("thread column fit", () => {
  it("the floor is a third of the column and never under eight lines", () => {
    expect(columnFitFloor(900, 22.4)).toBe(300);
    expect(columnFitFloor(420, 22.4)).toBeCloseTo(COLUMN_FIT_FLOOR_LINES * 22.4);
  });

  it("keeps the transcript at its floor whenever some steps can, with the fewest steps", () => {
    fc.assert(fc.property(columnArb, focusArb, lineHeightArb, (column, focus, lineHeight) => {
      const { fit, floor } = choose(column, focus, lineHeight);
      const painted = paint(column, fit);
      const options = reachable(column, focus);
      const fewest = options.find((option) => option.transcript >= floor - 0.5);
      if (fewest) {
        expect(painted.transcript).toBeGreaterThanOrEqual(floor - 0.5);
        expect(fit.steps.length).toBe(fewest.count);
      } else {
        // Nothing reaches the floor: every available step applies.
        expect(fit.steps).toEqual(columnFitOrder(focus));
      }
    }));
  });

  // Shrunk counterexample: the terminal's first cap went to a composer that
  // flexbox had squeezed, and the transcript landed half a pixel short.
  it("keeps the floor when the column was squeezing the composer too", () => {
    const column: Column = { available: 472, composer: 150, tray: 0, draft: 10, peek: 50, terminal: 336 };
    const { fit, floor } = choose(column, "composer", 24);
    expect(fit.steps).toEqual(["tray", "draft", "terminal"]);
    expect(paint(column, fit).transcript).toBeGreaterThanOrEqual(floor - 0.5);
  });

  it("never shrinks the part that has focus", () => {
    fc.assert(fc.property(columnArb, focusArb, lineHeightArb, (column, focus, lineHeight) => {
      const { fit } = choose(column, focus, lineHeight);
      if (focus === "terminal") {
        expect(fit.steps).not.toContain("terminal");
        expect(fit.terminalCap).toBeUndefined();
      } else {
        expect(fit.steps).not.toContain("peek");
      }
    }));
  });

  it("caps the terminal by the shortfall only, between its minimum and what it paints", () => {
    fc.assert(fc.property(columnArb, focusArb, lineHeightArb, (column, focus, lineHeight) => {
      const { fit, floor } = choose(column, focus, lineHeight);
      if (fit.terminalCap === undefined) return;
      const before = paint(column, { steps: fit.steps.filter((step) => step !== "terminal") });
      expect(fit.terminalCap).toBeGreaterThanOrEqual(COLUMN_FIT_TERMINAL_MIN);
      expect(fit.terminalCap).toBeLessThanOrEqual(Math.ceil(before.terminal));
      const after = paint(column, fit);
      // The terminal gave up no more than the transcript needed: it is at its
      // minimum, or the transcript lands on the floor (within a pixel).
      if (fit.terminalCap > COLUMN_FIT_TERMINAL_MIN) {
        expect(after.transcript).toBeLessThan(floor + 1.5);
      }
    }));
  });

  it("is stable: fitting again from its own answer changes nothing", () => {
    fc.assert(fc.property(columnArb, focusArb, lineHeightArb, (column, focus, lineHeight) => {
      const first = choose(column, focus, lineHeight).fit;
      const second = choose(column, focus, lineHeight, first).fit;
      expect(second).toEqual(first);
    }));
  });

  it("re-fits a settled column with one probe per level it weighs", () => {
    // Every resize frame re-fits. A column whose fit still holds measures
    // itself in place and, unless the terminal step is in play, one level
    // lower; a kept terminal cap is not re-derived from an uncapped column.
    fc.assert(fc.property(columnArb, focusArb, lineHeightArb, (column, focus, lineHeight) => {
      const first = choose(column, focus, lineHeight).fit;
      const again = choose(column, focus, lineHeight, first);
      expect(again.fit).toEqual(first);
      expect(again.probes).toBeLessThanOrEqual(first.terminalCap !== undefined ? 1 : first.steps.length > 0 ? 2 : 1);
    }));
  });

  it("keeps the terminal step only when dropping it would fall short", () => {
    fc.assert(fc.property(columnArb, lineHeightArb, fc.integer({ min: 1, max: 200 }), (column, lineHeight, grow) => {
      const { fit } = choose(column, "composer", lineHeight);
      if (fit.terminalCap === undefined) return;
      // The window grows; the chooser predicts rather than probes the drop.
      const taller = { ...column, available: column.available + grow };
      const next = choose(taller, "composer", lineHeight, fit).fit;
      if (!next.steps.includes("terminal")) return;
      const floor = columnFitFloor(taller.available, lineHeight);
      const dropped = paint(taller, { steps: next.steps.filter((step) => step !== "terminal") });
      expect(dropped.transcript).toBeLessThan(floor + lineHeight - 0.5);
    }));
  });

  it("does not step back down for a transcript that would only just reach the floor", () => {
    fc.assert(fc.property(columnArb, focusArb, lineHeightArb, fc.integer({ min: 1, max: 30 }), (column, focus, lineHeight, grow) => {
      const { fit } = choose(column, focus, lineHeight);
      if (fit.steps.length === 0) return;
      // The window grows a little: fewer steps would now just fit.
      const taller = { ...column, available: column.available + grow };
      const next = choose(taller, focus, lineHeight, fit).fit;
      if (next.steps.length >= fit.steps.length) return;
      const tallerFloor = columnFitFloor(taller.available, lineHeight);
      const lower = paint(taller, next);
      expect(lower.transcript).toBeGreaterThanOrEqual(tallerFloor + lineHeight - 0.5);
    }));
  });
});
