import fc from "fast-check";

/**
 * Layout rules for the capped, scrolling bands above a composer: the thread
 * view's `.composer__band` and the Star Map chat card's
 * `.star-map-chat-card__band`. Both draw overflow fades with sticky
 * `::before` / `::after` boxes. The composer's band can hold a single
 * dictation line, such as "No speech was transcribed." after an empty
 * dictation; the card's band holds sub-agent strips, decision batches and
 * queued turns, never dictation feedback.
 *
 * - R1: the band scrolls exactly as far as its rows overflow it, and not at
 *   all when they fit.
 * - R2: rows that fit are shown whole, with neither fade over them.
 * - R3: a band that overflows fades exactly the edges with rows past them.
 * - R4: a live transcript scrolls only past six lines, and then shows its
 *   newest line.
 */
export type BandRow =
  | {
    kind: "dictation";
    phase: "idle" | "connecting" | "listening" | "finishing";
    lines: number;
    error?: string;
    /** Lines of a transcript the draft did not take, held above the rest. */
    held?: number;
  }
  // Any other row of that height: a queued turn, a sub-agent strip, an error.
  | { kind: "block"; height: number };

export type BandScenario = {
  band: "composer" | "star-map";
  rows: BandRow[];
  /** Where to scroll the band, as a fraction of its scroll range. */
  scroll: number;
};

export type BandMeasurement = {
  rowsExtent: number;
  padding: number;
  innerHeight: number;
  clientHeight: number;
  scrollHeight: number;
  scrollTop: number;
  clippedRows: number[];
  topFade: number;
  bottomFade: number;
  previews: Array<{
    lines: number;
    lineHeight: number;
    clientHeight: number;
    scrollHeight: number;
    scrollTop: number;
  }>;
};

export const PREVIEW_VISIBLE_LINES = 6;

const NO_SPEECH = "No speech was transcribed.";

export const regressionBands: Array<{ name: string; scenario: BandScenario }> = [
  // The report: the line left after an empty dictation. The band scrolled
  // 4px and its bottom fade covered the line.
  {
    name: "a lone no-speech notice",
    scenario: { band: "composer", rows: [{ kind: "dictation", phase: "idle", lines: 0, error: NO_SPEECH }], scroll: 0 },
  },
  // Any one-line row did the same, including the lone "Connecting…" status.
  {
    name: "a lone status line",
    scenario: { band: "composer", rows: [{ kind: "dictation", phase: "connecting", lines: 0 }], scroll: 0 },
  },
  // The chat card's band shares the fade rules, so a row shorter than its
  // 24px fade scrolled there too.
  {
    name: "a lone short row in the chat card",
    scenario: { band: "star-map", rows: [{ kind: "block", height: 17 }], scroll: 0 },
  },
];

// Only the states `useComposerDictation` produces that draw a row: connecting
// has no transcript yet, and listening and finishing carry no error. Idle
// draws a row only for the no-speech notice, which follows an empty
// dictation. A transcript the draft did not take, or that a failure left
// behind, is held in a row of its own until it is added to the draft or
// discarded, through any dictation after it. A failure is shown in the
// composer's error rail, so it draws no row here.
const heldLines = fc.option(fc.integer({ min: 1, max: 9 }), { nil: undefined });
const dictationRow: fc.Arbitrary<BandRow> = fc.oneof(
  fc.record({
    kind: fc.constant("dictation" as const),
    phase: fc.constant("idle" as const),
    lines: fc.constant(0),
    error: fc.constant(NO_SPEECH),
    held: heldLines,
  }),
  fc.record({
    kind: fc.constant("dictation" as const),
    phase: fc.constant("idle" as const),
    lines: fc.constant(0),
    error: fc.constantFrom(
      "The draft is unavailable. Your transcript is held below.",
      "The microphone stopped sending audio before OpenAI finished the transcript. Check the input device in System Settings and try again.",
    ),
    held: fc.integer({ min: 1, max: 9 }),
  }),
  fc.record({
    kind: fc.constant("dictation" as const),
    phase: fc.constant("connecting" as const),
    lines: fc.constant(0),
    held: heldLines,
  }),
  fc.record({
    kind: fc.constant("dictation" as const),
    phase: fc.constantFrom("listening" as const, "finishing" as const),
    lines: fc.integer({ min: 0, max: 9 }),
    held: heldLines,
  }),
);

// Stand-ins for the bands' other rows, from a hairline to a tall queued turn.
const blockRows = (minLength: number) => fc.array(
  fc.record({ kind: fc.constant("block" as const), height: fc.integer({ min: 4, max: 140 }) }),
  { minLength, maxLength: 6 },
);
const scrollFraction = fc.oneof(fc.constant(0), fc.constant(1), fc.double({ min: 0, max: 1, noNaN: true }));

export const bandScenario: fc.Arbitrary<BandScenario> = fc.oneof(
  // The composer renders its dictation rows last, nearest the input.
  fc.record({
    band: fc.constant("composer" as const),
    rows: fc.tuple(blockRows(0), fc.option(dictationRow, { nil: undefined }))
      .filter(([blocks, dictation]) => blocks.length > 0 || dictation !== undefined)
      .map(([blocks, dictation]): BandRow[] => (dictation ? [...blocks, dictation] : blocks)),
    scroll: scrollFraction,
  }),
  fc.record({ band: fc.constant("star-map" as const), rows: blockRows(1), scroll: scrollFraction }),
);

export function bandLayoutViolations(measured: BandMeasurement): string[] {
  const violations: string[] = [];
  const range = measured.scrollHeight - measured.clientHeight;
  // Layout works in 1/64px and scroll sizes are whole pixels, so rows past
  // the edge by a fraction of a pixel may scroll by 0 or 1.
  const overflow = measured.rowsExtent + measured.padding - measured.innerHeight;
  const fits = overflow <= 1 / 64;
  if (fits ? range !== 0 : Math.abs(range - overflow) >= 1) {
    violations.push(`R1: the band scrolls ${range}px but its rows overflow it by ${overflow.toFixed(2)}px`
      + ` (rows ${measured.rowsExtent.toFixed(2)}px + padding ${measured.padding}px in ${measured.innerHeight.toFixed(2)}px).`);
  }
  if (range === 0) {
    if (measured.clippedRows.length > 0) {
      violations.push(`R2: rows ${measured.clippedRows.join(", ")} fit the band but are cut at its edge.`);
    }
    if (measured.topFade !== 0 || measured.bottomFade !== 0) {
      violations.push(`R2: rows that fit are faded (top ${measured.topFade}, bottom ${measured.bottomFade}).`);
    }
  } else {
    if ((measured.topFade === 1) !== measured.scrollTop > 0) {
      violations.push(`R3: top fade ${measured.topFade} with ${measured.scrollTop}px of rows above the band's edge.`);
    }
    if ((measured.bottomFade === 1) !== measured.scrollTop < range) {
      violations.push(`R3: bottom fade ${measured.bottomFade} with ${range - measured.scrollTop}px of rows below the band's edge.`);
    }
  }
  for (const preview of measured.previews) {
    const previewRange = preview.scrollHeight - preview.clientHeight;
    if (preview.lines <= PREVIEW_VISIBLE_LINES && previewRange > 0) {
      violations.push(`R4: a ${preview.lines}-line transcript scrolls ${previewRange}px.`);
    }
    if (preview.lines > PREVIEW_VISIBLE_LINES) {
      if (Math.abs(preview.clientHeight - PREVIEW_VISIBLE_LINES * preview.lineHeight) > 1) {
        violations.push(`R4: a ${preview.lines}-line transcript is ${preview.clientHeight}px, not ${PREVIEW_VISIBLE_LINES} lines.`);
      }
      if (previewRange - preview.scrollTop > 1) {
        violations.push(`R4: a ${preview.lines}-line transcript stops ${previewRange - preview.scrollTop}px short of its newest line.`);
      }
    }
  }
  return violations;
}
