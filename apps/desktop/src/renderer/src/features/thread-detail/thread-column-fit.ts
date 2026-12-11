/**
 * How the thread column shares its height while a thread terminal is open.
 *
 * The transcript, the composer and the terminal each had their own cap
 * (`min(286px, 24vh)` for attachments, `min(280px, 34vh)` for the draft,
 * 140–560px for the terminal) and nothing arbitrated between them, so in a
 * short window the transcript, the one surface being read, took the whole
 * deficit and could shrink to a few lines.
 *
 * The rule: while the terminal is open the transcript keeps at least a third
 * of the column, and never less than {@link COLUMN_FIT_FLOOR_LINES} lines.
 * When the column cannot hold that, the other parts give up height one step
 * at a time, in a fixed order, until it can. The part that has focus never
 * gives up height, so a step that would shrink it is skipped:
 *
 *  1. `tray`     the attachment tray becomes one row of small chips;
 *  2. `draft`    the draft's cap drops to {@link COLUMN_FIT_DRAFT_LINES} lines;
 *  3. `terminal` the terminal paints below its remembered height, down to
 *                {@link COLUMN_FIT_TERMINAL_MIN}px (skipped while it has focus);
 *  4. `peek`     the draft folds to a two-line peek (only while the terminal
 *                has focus; never while the composer does).
 *
 * When every available step is applied and the floor still does not hold,
 * the column keeps them all: nothing else can give.
 */

export type ColumnFitStep = "tray" | "draft" | "terminal" | "peek";

/** Where keyboard focus sits relative to the column's parts. */
export type ColumnFitFocus = "composer" | "terminal" | "other";

export const COLUMN_FIT_FLOOR_LINES = 8;
export const COLUMN_FIT_DRAFT_LINES = 5;
/** The terminal's own minimum (`.thread-terminal-panel { min-height }`). */
export const COLUMN_FIT_TERMINAL_MIN = 140;
/** Lines of transcript a maximized terminal leaves on screen. */
export const COLUMN_FIT_MAXIMIZED_LINES = 3;
/** Below this many lines the transcript stops pinning rows over its text. */
export const COLUMN_FIT_SHORT_TRANSCRIPT_LINES = 10;

/** The transcript's floor for a column `columnHeight` tall. */
export function columnFitFloor(columnHeight: number, lineHeight: number): number {
  return Math.max(COLUMN_FIT_FLOOR_LINES * lineHeight, columnHeight / 3);
}

/** The steps in the order they apply, leaving out what would shrink the
 *  focused part. */
export function columnFitOrder(focus: ColumnFitFocus): readonly ColumnFitStep[] {
  if (focus === "terminal") return ["tray", "draft", "peek"];
  return ["tray", "draft", "terminal"];
}

export type ColumnFit = {
  steps: readonly ColumnFitStep[];
  /** The terminal's painted cap while the `terminal` step applies. */
  terminalCap?: number;
};

export const NO_COLUMN_FIT: ColumnFit = { steps: [] };

/** What the column paints with a given fit applied. */
export type ColumnFitMeasurement = {
  transcript: number;
  terminal: number;
};

export type ColumnFitProbe = (fit: ColumnFit) => ColumnFitMeasurement;

export function sameColumnFit(a: ColumnFit, b: ColumnFit): boolean {
  return a.terminalCap === b.terminalCap
    && a.steps.length === b.steps.length
    && a.steps.every((step, index) => b.steps[index] === step);
}

/**
 * Choose the fewest steps that keep the transcript at `floor`.
 *
 * `probe` applies a fit and reports what the column then paints; more steps
 * never paint a shorter transcript. The search starts at the `current` number
 * of steps, so a column that already fits costs one probe and the one below
 * it. Going back below the current number needs `hysteresis` px of room past
 * the floor, so a draft growing and shrinking around one line does not make
 * the column flap. When no number of steps reaches the floor, every step
 * applies.
 *
 * The terminal step is computed rather than searched: the terminal gives up
 * exactly the transcript's shortfall at the level before it, never below
 * {@link COLUMN_FIT_TERMINAL_MIN} and never above what it already paints.
 *
 * Every resize re-fits, so a settled column must cost almost nothing. A cap
 * already in place that still lands the transcript on the floor is kept
 * without measuring the column uncapped. With `terminalPreferred` (the
 * terminal's remembered height), dropping the terminal step is predicted
 * rather than probed: uncapped, the terminal takes back exactly
 * `terminalPreferred - cap` from the transcript (or the transcript reaches 0
 * first), so a prediction short of the floor is final.
 */
export function chooseColumnFit({
  probe,
  floor,
  focus,
  current = NO_COLUMN_FIT,
  hysteresis = 0,
  terminalPreferred,
}: {
  probe: ColumnFitProbe;
  floor: number;
  focus: ColumnFitFocus;
  current?: ColumnFit;
  hysteresis?: number;
  terminalPreferred?: number;
}): ColumnFit {
  const order = columnFitOrder(focus);
  // Sub-pixel layout: a transcript within half a pixel of a bound reaches it.
  const holds = (transcript: number, needed: number) => transcript >= needed - 0.5;
  const evaluate = (count: number) => {
    const steps = order.slice(0, count);
    if (!steps.includes("terminal")) {
      const fit: ColumnFit = { steps };
      return { fit, transcript: probe(fit).transcript };
    }
    // A cap in place still fits when it lands the transcript on the floor,
    // or sits at the terminal's minimum with the transcript at or under it
    // (nothing left to give). Then there is no need to measure uncapped.
    if (current.terminalCap !== undefined && current.steps.join(" ") === steps.join(" ")) {
      const kept = probe(current).transcript;
      if (kept <= floor + 1.5 && (holds(kept, floor) || current.terminalCap <= COLUMN_FIT_TERMINAL_MIN)) {
        return { fit: current, transcript: kept };
      }
    }
    const before = probe({ steps: steps.filter((step) => step !== "terminal") });
    let cap = Math.min(
      Math.ceil(before.terminal),
      Math.max(COLUMN_FIT_TERMINAL_MIN, Math.floor(before.terminal - Math.max(0, floor - before.transcript))),
    );
    let fit: ColumnFit = { steps, terminalCap: cap };
    let transcript = probe(fit).transcript;
    // A transcript at 0 means flexbox was also squeezing the composer, and
    // what the terminal gives up refills the composer before the transcript
    // gets any. Once the composer is whole the next shortfall is exact, so a
    // second correction settles it; a third covers sub-pixel rounding.
    for (let pass = 0; pass < 3 && !holds(transcript, floor) && cap > COLUMN_FIT_TERMINAL_MIN; pass += 1) {
      cap = Math.max(COLUMN_FIT_TERMINAL_MIN, Math.floor(cap - (floor - transcript)));
      fit = { steps, terminalCap: cap };
      transcript = probe(fit).transcript;
    }
    return { fit, transcript };
  };
  let count = Math.min(current.steps.length, order.length);
  let result = evaluate(count);
  if (holds(result.transcript, floor)) {
    while (count > 0) {
      const cap = result.fit.terminalCap;
      if (order[count - 1] === "terminal" && cap !== undefined && terminalPreferred !== undefined
        && !holds(result.transcript - Math.max(0, terminalPreferred - cap), floor + hysteresis)) break;
      const lower = evaluate(count - 1);
      if (!holds(lower.transcript, floor + hysteresis)) break;
      count -= 1;
      result = lower;
    }
    return result.fit;
  }
  while (count < order.length) {
    count += 1;
    result = evaluate(count);
    if (holds(result.transcript, floor)) break;
  }
  return result.fit;
}
