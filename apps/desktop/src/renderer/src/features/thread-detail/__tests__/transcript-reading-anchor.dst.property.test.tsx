import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { createTranscriptReadingAnchor } from "../transcript-reading-anchor";

// Deterministic simulation of the browser callbacks around the reading
// anchor. A wheel or a clamp moves scrollTop at once, but its scroll event
// (which captures) arrives later and coalesces with others. A layout change
// queues a restore (ResizeObserver, or a window commit's onWindowCommit).
// The generated picks deliver pending callbacks in any order.

const VIEWPORT = 200;
const LINE = 32;
const GAP = 10;
const FIRST_TOP = 100;
const TAIL = 60;

type Command =
  | { kind: "resize"; block: number; delta: number }
  | { kind: "wheel"; delta: number }
  | { kind: "deliver"; pick: number }
  | { kind: "settle"; picks: number[] };

type Scenario = { heights: number[]; requestedFraction: number; commands: Command[] };

// Chromium lays out in 1/64px units, so sizes and their sums are exact there.
const layoutUnits = (min: number, max: number) =>
  fc.integer({ min: min * 64, max: max * 64 }).map((value) => value / 64);

const command: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({ kind: fc.constant("resize" as const), block: fc.nat({ max: 3 }), delta: layoutUnits(-16, 16) }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("wheel" as const), delta: fc.integer({ min: -60, max: 60 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("deliver" as const), pick: fc.nat({ max: 7 }) }) },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("settle" as const), picks: fc.array(fc.nat({ max: 7 }), { maxLength: 8 }) }),
  },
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
  const contentHeight = () => Math.round(tops()[heights.length - 1]! + heights[heights.length - 1]! + TAIL);
  const maxScrollTop = () => Math.max(0, contentHeight() - VIEWPORT);

  const scroller = document.createElement("div");
  document.body.append(scroller);
  let scrollTop = 0;
  type Pending = "scroll" | "restore";
  const pending: Pending[] = [];
  const queue = (callback: Pending) => {
    // Chromium coalesces scroll events; a resize queues one observer callback.
    if (!pending.includes(callback)) pending.push(callback);
  };
  const setScrollTop = (top: number) => {
    const next = Math.max(0, Math.min(Math.round(top), maxScrollTop()));
    if (next !== scrollTop) queue("scroll");
    scrollTop = next;
  };
  Object.defineProperties(scroller, {
    clientHeight: { value: VIEWPORT },
    scrollHeight: { get: contentHeight },
    scrollTop: { get: () => scrollTop, set: setScrollTop },
  });
  scroller.getBoundingClientRect = () => new DOMRect(0, 0, 400, VIEWPORT);
  const rowIds: string[] = [];
  heights.forEach((_, index) => {
    const row = document.createElement("div");
    row.id = `dst-row-${index}`;
    row.className = "transcript-list__item";
    const article = document.createElement("article");
    article.getBoundingClientRect = () => new DOMRect(0, tops()[index]! - scrollTop, 160, heights[index]!);
    row.append(article);
    scroller.append(row);
    rowIds.push(row.id);
  });
  const anchor = createTranscriptReadingAnchor();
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
  // TranscriptList captures on a scroll event only when scrollTop moved
  // since its last snapshot.
  let snapshotScrollTop = scrollTop;
  let intended = requested;
  let anchored = blockAt(scrollTop);
  let corrected = false;
  // Layout change above the reader that no restore has seen yet. The reader
  // never sees that intermediate frame, so a scroll moves from the corrected
  // position.
  let unseenShift = 0;

  // The reader's scroll is their new intent, measured from the corrected
  // position, once a callback lets the anchor see that scrollTop moved. A
  // scroll that comes back to the same pixel first is invisible to it.
  let readerScrolled = false;
  let observedScrollTop = scrollTop;
  const restore = () => {
    if (readerScrolled && scrollTop !== observedScrollTop) intended = scrollTop + unseenShift;
    readerScrolled = false;
    const before = scrollTop;
    anchor.restore(scroller);
    unseenShift = 0;
    observedScrollTop = scrollTop;
    if (scrollTop !== before) corrected = true;
  };
  const deliver = (pick: number) => {
    const callback = pending.splice(pick % pending.length, 1)[0]!;
    // TranscriptList's onScroll restores before syncScrollState captures.
    restore();
    if (callback === "scroll") {
      // It captures only when scrollTop moved since its last snapshot, and
      // then follows the block now at the reading line from where the
      // reader is.
      const moved = scrollTop !== snapshotScrollTop;
      anchor.capture(scroller, rowIds, moved);
      snapshotScrollTop = scrollTop;
      const next = blockAt(scrollTop);
      if (moved && next !== anchored) {
        anchored = next;
        intended = scrollTop;
      }
    }
  };

  for (const [index, cmd] of commands.entries()) {
    if (cmd.kind === "resize") {
      if (heights[cmd.block]! + cmd.delta < 20) continue;
      heights[cmd.block]! += cmd.delta;
      if (cmd.block < anchored) {
        intended += cmd.delta;
        unseenShift += cmd.delta;
      } else {
        intended = Math.min(intended, maxScrollTop());
      }
      setScrollTop(scrollTop);
      queue("restore");
      corrected = false;
    } else if (cmd.kind === "wheel") {
      const before = scrollTop;
      setScrollTop(scrollTop + cmd.delta);
      // Scrolling down to the end glues the list and clears the anchor.
      if (scrollTop > before && maxScrollTop() - scrollTop <= 1) return;
      if (scrollTop !== before) readerScrolled = true;
      corrected = false;
    } else if (pending.length > 0 && cmd.kind === "deliver") {
      deliver(cmd.pick);
    } else if (cmd.kind === "settle") {
      let picks = 0;
      while (pending.length > 0) {
        deliver(cmd.picks[picks % Math.max(1, cmd.picks.length)] ?? 0);
        picks += 1;
        if (picks > 50) throw new Error("callbacks did not settle");
      }
      // The block the reader settles on may differ from the one the anchor
      // follows only when a block ended above the reading line; the model
      // follows the anchor's block between the reader's own scrolls.
      const target = Math.max(0, Math.min(intended, maxScrollTop()));
      const drift = scrollTop - target;
      const held = corrected ? Math.abs(drift) <= 0.5 + 1e-9 : Math.abs(drift) < 1;
      expect({ step: `${index}: settle`, drift: held ? "held" : drift })
        .toEqual({ step: `${index}: settle`, drift: "held" });
    }
  }
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("transcript reading anchor callbacks in any order", () => {
  // Content above grew 2.5px, then the reader scrolled up a pixel before any
  // callback ran. The scroll event restores before it captures, and that
  // restore measured the growth from the landing's baseline, so it applied
  // the half pixel the reader had just scrolled away from on top.
  it("corrects a reflow that lands between the reader's scroll and its event", () => {
    replay({
      heights: [354.328125, 301.59375, 40, 62.578125],
      requestedFraction: 0.622,
      commands: [
        { kind: "resize", block: 0, delta: 2.515625 },
        { kind: "wheel", delta: -1 },
        { kind: "settle", picks: [] },
      ],
    });
  });

  it("settles where the reader intended", () => {
    fc.assert(fc.property(scenario, replay));
  });
});
