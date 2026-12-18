import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  chooseColumnFit,
  columnFitFloor,
  columnFitOrder,
  COLUMN_FIT_DRAFT_MIN_DEFAULT,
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
 * transcript sees any of it.
 */
type Column = {
  available: number;
  composerBase: number;
  tray: number;
  trayStrip: number;
  draftNatural: number;
  draftMin: number;
  draftMaxCss: number;
  peekHeight: number;
  terminal: number;
};

function paint(column: Column, fit: ColumnFit): ColumnFitMeasurement {
  const tray = fit.steps.includes("peek")
    ? 0
    : fit.steps.includes("tray")
      ? column.trayStrip
      : column.tray;
  const draftLimit = fit.steps.includes("peek")
    ? column.peekHeight
    : fit.steps.includes("draft")
      ? Math.min(column.draftMaxCss, fit.draftCap ?? column.draftMin)
      : column.draftMaxCss;
  const draft = Math.min(column.draftNatural, draftLimit);
  const composer = column.composerBase + tray + draft;
  const terminal = Math.max(
    COLUMN_FIT_TERMINAL_MIN,
    Math.min(column.terminal, fit.terminalCap ?? Infinity),
  );
  const overflow = composer + terminal - column.available;
  if (overflow <= 0) return { transcript: -overflow, draft, terminal };
  // Shrink by flex basis, holding the terminal at its minimum.
  const terminalShrink = Math.min(
    terminal - COLUMN_FIT_TERMINAL_MIN,
    (overflow * terminal) / (composer + terminal),
  );
  return { transcript: 0, draft, terminal: terminal - terminalShrink };
}

const columnArb = fc.record({
  available: fc.integer({ min: 300, max: 1400 }),
  composerBase: fc.integer({ min: 60, max: 160 }),
  tray: fc.oneof(fc.constant(0), fc.integer({ min: 46, max: 250 })),
  draftNatural: fc.integer({ min: 48, max: 320 }),
  terminal: fc.integer({ min: COLUMN_FIT_TERMINAL_MIN, max: 560 }),
}).map(({ available, composerBase, tray, draftNatural, terminal }): Column => ({
  available,
  composerBase,
  tray,
  trayStrip: tray > 0 ? Math.min(46, tray) : 0,
  draftNatural,
  draftMin: COLUMN_FIT_DRAFT_MIN_DEFAULT,
  draftMaxCss: Math.min(280, Math.floor(available * 0.34)),
  peekHeight: 70,
  terminal,
}));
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
    draftMin: column.draftMin,
    draftPreferred: Math.min(column.draftMaxCss, column.draftNatural),
    terminalPreferred: column.terminal,
  });
  return { fit, floor, probes };
}

/** Every fit the chooser may pick from, least intrusive first. */
function reachable(column: Column, focus: ColumnFitFocus) {
  const order = columnFitOrder(focus);
  return Array.from({ length: order.length + 1 }, (_, count) => {
    const steps = order.slice(0, count);
    // The most each continuous step can give: down to its floor.
    const draftCap = steps.includes("draft") && !steps.includes("peek") ? column.draftMin : undefined;
    const terminalCap = steps.includes("terminal") ? COLUMN_FIT_TERMINAL_MIN : undefined;
    return { count, transcript: paint(column, { steps, draftCap, terminalCap }).transcript };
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
    const column: Column = {
      available: 472,
      composerBase: 4,
      tray: 0,
      trayStrip: 0,
      draftNatural: 146,
      draftMin: 136,
      draftMaxCss: 160,
      peekHeight: 70,
      terminal: 336,
    };
    const { fit, floor } = choose(column, "composer", 24);
    expect(fit.steps).toEqual(["tray", "draft", "terminal"]);
    expect(paint(column, fit).transcript).toBeGreaterThanOrEqual(floor - 0.5);
  });

  // Shrunk counterexample: growing the draft by 1px past the available room
  // previously snapped the composer from 137px down to the hardcoded 5-line
  // cliff instead of keeping the current height and scrolling.
  it("growing the draft while typing never shrinks the painted draft box (shrunk regression)", () => {
    const base: Omit<Column, "draftNatural"> = {
      available: 574,
      composerBase: 60,
      tray: 60,
      trayStrip: 46,
      draftMin: 136,
      draftMaxCss: 195,
      peekHeight: 70,
      terminal: 140,
    };
    const col1: Column = { ...base, draftNatural: 137 };
    const col2: Column = { ...base, draftNatural: 138 };
    const fit1 = choose(col1, "composer", 22.4).fit;
    const fit2 = choose(col2, "composer", 22.4, fit1).fit;
    expect(paint(col2, fit2).draft).toBeGreaterThanOrEqual(paint(col1, fit1).draft);
  });

  it("growing the draft line by line never shrinks the painted draft box", () => {
    fc.assert(
      fc.property(
        columnArb,
        fc.integer({ min: 1, max: 140 }),
        fc.constantFrom<ColumnFitFocus>("composer", "other"),
        lineHeightArb,
        (col1, extra, focus, lineHeight) => {
          const col2: Column = { ...col1, draftNatural: col1.draftNatural + extra };
          const fit1 = choose(col1, focus, lineHeight).fit;
          const fit2 = choose(col2, focus, lineHeight, fit1).fit;
          expect(paint(col2, fit2).draft).toBeGreaterThanOrEqual(paint(col1, fit1).draft);
        },
      ),
    );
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

  it("caps the draft by the shortfall only, between its five-line floor and what it paints", () => {
    fc.assert(fc.property(columnArb, focusArb, lineHeightArb, (column, focus, lineHeight) => {
      const { fit, floor } = choose(column, focus, lineHeight);
      if (fit.draftCap === undefined || fit.steps.includes("terminal") || fit.steps.includes("peek")) return;
      const before = paint(column, { steps: fit.steps.filter((step) => step !== "draft") });
      expect(fit.draftCap).toBeGreaterThanOrEqual(column.draftMin);
      expect(fit.draftCap).toBeLessThanOrEqual(Math.ceil(before.draft));
      const after = paint(column, fit);
      if (fit.draftCap > column.draftMin) {
        expect(after.transcript).toBeLessThan(floor + 1.5);
      }
    }));
  });

  it("caps the terminal by the shortfall only, between its minimum and what it paints", () => {
    fc.assert(fc.property(columnArb, focusArb, lineHeightArb, (column, focus, lineHeight) => {
      const { fit, floor } = choose(column, focus, lineHeight);
      if (fit.terminalCap === undefined) return;
      const before = paint(column, {
        steps: fit.steps.filter((step) => step !== "terminal"),
        ...(fit.draftCap !== undefined ? { draftCap: fit.draftCap } : {}),
      });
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

  it("re-fits a settled column with one probe when capped and never lifts a held draft cap", () => {
    // Every resize or focus frame re-fits. A settled capped draft or terminal
    // measures itself in place (1 probe) and predicts step-down without ever
    // lifting the cap from the DOM (which would clobber scrollTop).
    fc.assert(fc.property(columnArb, focusArb, lineHeightArb, (column, focus, lineHeight) => {
      const first = choose(column, focus, lineHeight).fit;
      const again = choose(column, focus, lineHeight, first);
      expect(again.fit).toEqual(first);
      const maxProbes = first.terminalCap !== undefined || first.draftCap !== undefined
        ? 1
        : first.steps.length > 0
          ? 2
          : 1;
      expect(again.probes).toBeLessThanOrEqual(maxProbes);
    }));
  });

  it("never sets draftCap below draftMin even when the draft shrinks under an existing cap", () => {
    fc.assert(
      fc.property(
        columnArb,
        fc.integer({ min: 48, max: 320 }),
        fc.constantFrom<ColumnFitFocus>("composer", "other"),
        lineHeightArb,
        (col1, nextDraftNatural, focus, lineHeight) => {
          const fit1 = choose(col1, focus, lineHeight).fit;
          const col2: Column = { ...col1, draftNatural: nextDraftNatural };
          const fit2 = choose(col2, focus, lineHeight, fit1).fit;
          if (fit2.draftCap !== undefined) {
            expect(fit2.draftCap).toBeGreaterThanOrEqual(col2.draftMin);
          }
        },
      ),
    );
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
      const dropped = paint(taller, { steps: ["tray", "draft"], draftCap: taller.draftMin });
      expect(dropped.transcript).toBeLessThan(floor + lineHeight - 0.5);
    }));
  });

  it("keeps the peek step only when dropping it would fall short", () => {
    fc.assert(fc.property(columnArb, lineHeightArb, fc.integer({ min: 1, max: 200 }), (column, lineHeight, grow) => {
      const { fit } = choose(column, "terminal", lineHeight);
      if (!fit.steps.includes("peek")) return;
      const taller = { ...column, available: column.available + grow };
      const next = choose(taller, "terminal", lineHeight, fit).fit;
      if (!next.steps.includes("peek")) return;
      const floor = columnFitFloor(taller.available, lineHeight);
      const dropped = paint(taller, { steps: ["tray", "draft"], draftCap: taller.draftMin });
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
      // When stepping down into `draft`, the continuous cap intentionally
      // reclaims surplus room back down to `floor`; hysteresis is measured at
      // the tightest cap (`draftMin`) of the stepped-down level.
      const tightestFit: ColumnFit = next.steps.at(-1) === "draft"
        ? { steps: next.steps, draftCap: taller.draftMin }
        : next;
      const lower = paint(taller, tightestFit);
      expect(lower.transcript).toBeGreaterThanOrEqual(tallerFloor + lineHeight - 0.5);
    }));
  });
});
