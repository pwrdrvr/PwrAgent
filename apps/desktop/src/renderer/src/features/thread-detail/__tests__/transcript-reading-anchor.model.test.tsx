import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { createTranscriptReadingAnchor } from "../transcript-reading-anchor";

// A model of the reading anchor after a remount lands on a saved row. The
// reader's intended scrollTop follows layout changes above the block they
// are reading and their own scrolls; Chromium rounds every scroll to a whole
// pixel. The model derives the block at the reading line from geometry
// alone, so it shares none of the anchor's bookkeeping.
//
// Scope: the reader starts in the first 70% of the range. At the end of the
// range a sub-pixel resize can move the rounded scrollHeight by a pixel and
// clamp the reader; the anchor accepts a clamp that small, so a later
// regrowth can leave them up to 1.5px off. Scrolling down to the end glues
// the list to the bottom instead, which clears the anchor.

const VIEWPORT = 200;
const LINE = 32;
const GAP = 10;
const FIRST_TOP = 100;
const TAIL = 60;

type Command =
  | { kind: "resize"; block: number; delta: number }
  | { kind: "echo" }
  | { kind: "wheel"; delta: number };

type Scenario = {
  heights: number[];
  requestedFraction: number;
  commands: Command[];
};

// Chromium lays out in 1/64px units, so sizes and their sums are exact there.
const layoutUnits = (min: number, max: number) =>
  fc.integer({ min: min * 64, max: max * 64 }).map((value) => value / 64);

const command: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({ kind: fc.constant("resize" as const), block: fc.nat({ max: 3 }), delta: layoutUnits(-16, 16) }),
  },
  { weight: 2, arbitrary: fc.constant({ kind: "echo" as const }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("wheel" as const), delta: fc.integer({ min: -60, max: 60 }) }) },
);

const scenario: fc.Arbitrary<Scenario> = fc.record({
  heights: fc.array(layoutUnits(40, 400), { minLength: 4, maxLength: 4 }),
  requestedFraction: fc.integer({ min: 0, max: 700 }).map((value) => value / 1000),
  commands: fc.array(command, { minLength: 1, maxLength: 30, size: "max" }),
});

function replay({ heights: initialHeights, requestedFraction, commands }: Scenario) {
  document.body.replaceChildren();
  const heights = [...initialHeights];
  const tops = () => {
    const result: number[] = [];
    let top = FIRST_TOP;
    for (const height of heights) {
      result.push(top);
      top += height + GAP;
    }
    return result;
  };
  // Chromium reports whole-pixel scroll heights, so the range ends on a pixel.
  const contentHeight = () => Math.round(tops()[heights.length - 1]! + heights[heights.length - 1]! + TAIL);
  const maxScrollTop = () => Math.max(0, contentHeight() - VIEWPORT);

  const scroller = document.createElement("div");
  document.body.append(scroller);
  let scrollTop = 0;
  Object.defineProperties(scroller, {
    clientHeight: { value: VIEWPORT },
    scrollHeight: { get: contentHeight },
    scrollTop: {
      get: () => scrollTop,
      set: (top: number) => {
        scrollTop = Math.max(0, Math.min(Math.round(top), maxScrollTop()));
      },
    },
  });
  scroller.getBoundingClientRect = () => new DOMRect(0, 0, 400, VIEWPORT);
  const rowIds: string[] = [];
  heights.forEach((_, index) => {
    const row = document.createElement("div");
    row.id = `model-row-${index}`;
    row.className = "transcript-list__item";
    const article = document.createElement("article");
    article.getBoundingClientRect = () => new DOMRect(0, tops()[index]! - scrollTop, 160, heights[index]!);
    row.append(article);
    scroller.append(row);
    rowIds.push(row.id);
  });
  const anchor = createTranscriptReadingAnchor();

  // The block the reader is on: the last that starts at or above the reading
  // line, or the next one when that block ended above the line.
  const blockAt = (top: number) => {
    const line = top + LINE;
    const starts = tops();
    let index = -1;
    for (const [candidate, start] of starts.entries()) if (start <= line) index = candidate;
    if (index === -1) return 0;
    if (starts[index]! + heights[index]! >= line) return index;
    return Math.min(index + 1, heights.length - 1);
  };

  const requested = requestedFraction * maxScrollTop();
  scroller.scrollTop = requested;
  anchor.land(scroller, rowIds, scrollTop - requested);
  let intended = requested;
  let anchored = blockAt(scrollTop);

  const check = (step: string, corrected: boolean) => {
    const target = Math.max(0, Math.min(intended, maxScrollTop()));
    const drift = scrollTop - target;
    // Shifts under a pixel wait for the next correction; a correction lands
    // on the nearest pixel. The epsilon absorbs float sums at exact halves.
    const held = corrected ? Math.abs(drift) <= 0.5 + 1e-9 : Math.abs(drift) < 1;
    expect({ step, anchored, drift: held ? "held" : drift }).toEqual({ step, anchored, drift: "held" });
  };
  check("land", false);

  for (const [index, cmd] of commands.entries()) {
    const step = `${index}: ${JSON.stringify(cmd)}`;
    if (cmd.kind === "resize") {
      if (heights[cmd.block]! + cmd.delta < 20) continue;
      heights[cmd.block]! += cmd.delta;
      // Content above the reader moves them with it. Content at or below
      // them never scrolls the list, but the end of the range can clamp them,
      // and they stay where the clamp left them.
      if (cmd.block < anchored) intended += cmd.delta;
      else intended = Math.min(intended, maxScrollTop());
      // The browser clamps scrollTop to the new range before the callback.
      scroller.scrollTop = scrollTop;
      const before = scrollTop;
      anchor.restore(scroller);
      check(step, scrollTop !== before);
    } else if (cmd.kind === "echo") {
      anchor.capture(scroller, rowIds, true);
      const next = blockAt(scrollTop);
      if (next !== anchored) {
        anchored = next;
        intended = scrollTop;
      }
      check(step, false);
    } else {
      const before = scrollTop;
      scroller.scrollTop = scrollTop + cmd.delta;
      // Scrolling down to the end glues the list to the bottom, which clears
      // the anchor (TranscriptList's syncScrollState); bottom-follow owns it.
      if (scrollTop > before && maxScrollTop() - scrollTop <= 1) return;
      anchor.capture(scroller, rowIds, true);
      const next = blockAt(scrollTop);
      // A scroll that moved is the reader's new intent, on whichever block.
      // One that did not move (a zero delta, or held at the top) changes
      // nothing, like the echo of the anchor's own correction.
      if (scrollTop !== before || next !== anchored) {
        anchored = next;
        intended = scrollTop;
      }
      check(step, false);
    }
  }
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("transcript reading anchor model", () => {
  // The remount landed half a pixel past its request. The reader then
  // scrolled a pixel, and a pixel of content grew above them. Capturing that
  // scroll kept the landing's baseline, so the anchor saw a half-pixel shift,
  // left it in the deadband, and the row moved a full pixel.
  it("corrects a reflow above after the reader scrolls away from a landing", () => {
    replay({
      heights: [40, 40, 40, 45.5],
      requestedFraction: 0.6955128205128205,
      commands: [
        { kind: "wheel", delta: 1 },
        { kind: "resize", block: 0, delta: 1 },
      ],
    });
  });

  it("keeps the reader where they intended through resizes, echoes and scrolls", () => {
    fc.assert(fc.property(scenario, replay));
  });
});
