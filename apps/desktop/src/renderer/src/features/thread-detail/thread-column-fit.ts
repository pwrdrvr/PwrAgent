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
 *  2. `draft`    the draft caps at the room available above the transcript
 *                floor (never below {@link COLUMN_FIT_DRAFT_LINES} lines), so
 *                typing past that height scrolls instead of shrinking the box;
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
/** Default five-line draft floor at the 14px editor text size (5 × 22 + 26). */
export const COLUMN_FIT_DRAFT_MIN_DEFAULT = 136;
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
  /** The draft's painted cap while the `draft` step applies (without `peek`). */
  draftCap?: number;
  /** The terminal's painted cap while the `terminal` step applies. */
  terminalCap?: number;
};

export const NO_COLUMN_FIT: ColumnFit = { steps: [] };

/** What the column paints with a given fit applied. */
export type ColumnFitMeasurement = {
  transcript: number;
  draft: number;
  terminal: number;
};

export type ColumnFitProbe = (fit: ColumnFit) => ColumnFitMeasurement;

export function sameColumnFit(a: ColumnFit, b: ColumnFit): boolean {
  return a.draftCap === b.draftCap
    && a.terminalCap === b.terminalCap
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
 * Both the `draft` and `terminal` steps compute continuous caps rather than
 * jumping to a hardcoded cliff:
 * - `draft` gives up only the transcript's shortfall at the level before it,
 *   never below `draftMin` (five lines) and never above what it already paints,
 *   so overflowing by one more line keeps the box the same height and scrolls.
 * - `terminal` gives up only the remaining shortfall (with `draft` at
 *   `draftMin`), never below {@link COLUMN_FIT_TERMINAL_MIN} and never above
 *   what it already paints.
 *
 * Every resize re-fits, so a settled column must cost almost nothing. A cap
 * already in place that still lands the transcript on the floor is kept
 * without measuring the column uncapped. With `draftPreferred` /
 * `terminalPreferred`, dropping a capped step is predicted rather than probed
 * so an already-capped draft never removes its cap from the DOM (which would
 * force layout and clamp `scrollTop` back to 0).
 */
export function chooseColumnFit({
  probe,
  floor,
  focus,
  current = NO_COLUMN_FIT,
  hysteresis = 0,
  draftMin = COLUMN_FIT_DRAFT_MIN_DEFAULT,
  draftPreferred,
  terminalPreferred,
}: {
  probe: ColumnFitProbe;
  floor: number;
  focus: ColumnFitFocus;
  current?: ColumnFit;
  hysteresis?: number;
  draftMin?: number;
  draftPreferred?: number;
  terminalPreferred?: number;
}): ColumnFit {
  const order = columnFitOrder(focus);
  // Sub-pixel layout: a transcript within half a pixel of a bound reaches it.
  const holds = (transcript: number, needed: number) => transcript >= needed - 0.5;
  const sameSteps = (a: readonly ColumnFitStep[], b: readonly ColumnFitStep[]) =>
    a.length === b.length && a.every((step, index) => b[index] === step);

  const evaluate = (count: number) => {
    const steps = order.slice(0, count);
    const hasDraft = steps.includes("draft");
    const hasTerminal = steps.includes("terminal");
    const hasPeek = steps.includes("peek");

    if (!hasDraft && !hasTerminal) {
      const fit: ColumnFit = { steps };
      const measured = probe(fit);
      return { fit, transcript: measured.transcript, draft: measured.draft };
    }

    if (hasPeek) {
      // Peek caps the draft to two lines via CSS regardless of `draftCap`.
      const fit: ColumnFit = { steps };
      const measured = probe(fit);
      return { fit, transcript: measured.transcript, draft: measured.draft };
    }

    if (hasDraft && !hasTerminal) {
      // A draft cap already in place that still lands the transcript on the
      // floor (or sits at `draftMin` with the transcript at or under the floor)
      // is kept without touching the DOM. When the column resizes around an
      // existing cap and the transcript is not squeezed to 0, adjust the cap
      // directly from `kept` without ever removing `draft` from the DOM.
      if (current.draftCap !== undefined && sameSteps(current.steps, steps)) {
        const kept = probe(current);
        if (kept.transcript <= floor + 1.5 && (holds(kept.transcript, floor) || current.draftCap <= draftMin)) {
          return { fit: current, transcript: kept.transcript, draft: kept.draft };
        }
        if (kept.transcript > 0 && (kept.transcript < floor || draftPreferred !== undefined)) {
          const upper = kept.transcript < floor
            ? Math.ceil(kept.draft)
            : Math.ceil(draftPreferred!);
          let cap = Math.max(
            draftMin,
            Math.min(upper, Math.floor(kept.draft - (floor - kept.transcript) + 0.5)),
          );
          let fit: ColumnFit = { steps, draftCap: cap };
          let measured = probe(fit);
          for (let pass = 0; pass < 3 && !holds(measured.transcript, floor) && cap > draftMin; pass += 1) {
            cap = Math.max(draftMin, Math.floor(cap - (floor - measured.transcript) + 0.5));
            fit = { steps, draftCap: cap };
            measured = probe(fit);
          }
          return { fit, transcript: measured.transcript, draft: measured.draft };
        }
      }
      const before = probe({ steps: steps.filter((step) => step !== "draft") });
      const shortfall = Math.max(0, floor - before.transcript);
      // If the column already holds the floor without `draft` or the draft is
      // already at/under its five-line floor, capping changes nothing — skip
      // the redundant probe.
      if (shortfall === 0 || before.draft <= draftMin) {
        return {
          fit: { steps, draftCap: Math.max(draftMin, Math.ceil(before.draft)) },
          transcript: before.transcript,
          draft: before.draft,
        };
      }
      // Rounding to the nearest pixel (+0.5 before floor) keeps `transcript >= floor - 0.5`
      // while ensuring any integer draft height that just satisfied `holds` never shrinks
      // by a pixel when it overflows by one line.
      let cap = Math.min(
        Math.ceil(before.draft),
        Math.max(draftMin, Math.floor(before.draft - shortfall + 0.5)),
      );
      let fit: ColumnFit = { steps, draftCap: cap };
      let measured = probe(fit);
      for (let pass = 0; pass < 3 && !holds(measured.transcript, floor) && cap > draftMin; pass += 1) {
        cap = Math.max(draftMin, Math.floor(cap - (floor - measured.transcript) + 0.5));
        fit = { steps, draftCap: cap };
        measured = probe(fit);
      }
      return { fit, transcript: measured.transcript, draft: measured.draft };
    }

    // `hasTerminal`: `draft` (if present in `steps`) has already given up all
    // room down to `draftMin` before the terminal gives up height.
    const terminalDraftCap = hasDraft ? draftMin : undefined;
    if (
      current.terminalCap !== undefined
      && current.draftCap === terminalDraftCap
      && sameSteps(current.steps, steps)
    ) {
      const kept = probe(current);
      if (kept.transcript <= floor + 1.5 && (holds(kept.transcript, floor) || current.terminalCap <= COLUMN_FIT_TERMINAL_MIN)) {
        return { fit: current, transcript: kept.transcript, draft: kept.draft };
      }
    }
    const before = probe({
      steps: steps.filter((step) => step !== "terminal"),
      ...(terminalDraftCap !== undefined ? { draftCap: terminalDraftCap } : {}),
    });
    let cap = Math.min(
      Math.ceil(before.terminal),
      Math.max(COLUMN_FIT_TERMINAL_MIN, Math.floor(before.terminal - Math.max(0, floor - before.transcript))),
    );
    let fit: ColumnFit = {
      steps,
      ...(terminalDraftCap !== undefined ? { draftCap: terminalDraftCap } : {}),
      terminalCap: cap,
    };
    let measured = probe(fit);
    // A transcript at 0 means flexbox was also squeezing the composer, and
    // what the terminal gives up refills the composer before the transcript
    // gets any. Once the composer is whole the next shortfall is exact, so a
    // second correction settles it; a third covers sub-pixel rounding.
    for (let pass = 0; pass < 3 && !holds(measured.transcript, floor) && cap > COLUMN_FIT_TERMINAL_MIN; pass += 1) {
      cap = Math.max(COLUMN_FIT_TERMINAL_MIN, Math.floor(cap - (floor - measured.transcript)));
      fit = {
        steps,
        ...(terminalDraftCap !== undefined ? { draftCap: terminalDraftCap } : {}),
        terminalCap: cap,
      };
      measured = probe(fit);
    }
    return { fit, transcript: measured.transcript, draft: measured.draft };
  };

  let count = Math.min(current.steps.length, order.length);
  let result = evaluate(count);
  if (holds(result.transcript, floor)) {
    while (count > 0) {
      const lastStep = order[count - 1];
      const previousStep = count >= 2 ? order[count - 2] : undefined;
      const cap = result.fit.terminalCap;
      if (lastStep === "terminal" && cap !== undefined && terminalPreferred !== undefined
        && !holds(result.transcript - Math.max(0, terminalPreferred - cap), floor + hysteresis)) break;
      if (lastStep === "draft" && result.fit.draftCap !== undefined && draftPreferred !== undefined
        && !holds(result.transcript - Math.max(0, draftPreferred - result.draft), floor + hysteresis)) break;
      // Stepping down from `terminal` or `peek` into `draft`: test whether the
      // tightest `draft` cap (`draftMin`) reaches `floor + hysteresis`. We
      // cannot test `evaluate(count - 1)` against `floor + hysteresis` directly
      // because its continuous `draftCap` intentionally absorbs surplus height
      // back down to `floor`.
      if ((lastStep === "terminal" || lastStep === "peek") && previousStep === "draft") {
        if (lastStep === "peek" && draftPreferred !== undefined
          && !holds(result.transcript - Math.max(0, Math.min(draftPreferred, draftMin) - result.draft), floor + hysteresis)) {
          break;
        }
        const tightest = probe({ steps: order.slice(0, count - 1), draftCap: draftMin });
        if (!holds(tightest.transcript, floor + hysteresis)) break;
        count -= 1;
        result = evaluate(count);
        continue;
      }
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
