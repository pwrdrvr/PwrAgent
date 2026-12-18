import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { createTranscriptReadingAnchor } from "../transcript-reading-anchor";

type Box = { top: number; height: number };

// Chromium snaps scrollTop to whole device pixels; `snap` models that.
function fixture(snap: (top: number) => number = (top) => top) {
  const scroller = document.createElement("div");
  document.body.append(scroller);
  const viewportHeight = 200;
  let contentHeight = 1_100;
  let scrollTop = 0;
  Object.defineProperties(scroller, {
    clientHeight: { value: viewportHeight },
    scrollHeight: { get: () => contentHeight },
    scrollTop: {
      get: () => scrollTop,
      set: (top: number) => {
        scrollTop = Math.max(0, Math.min(snap(top), contentHeight - viewportHeight));
      },
    },
  });
  scroller.getBoundingClientRect = () => new DOMRect(0, 0, 400, viewportHeight);

  const rowIds: string[] = [];
  const anchor = createTranscriptReadingAnchor();
  return {
    scroller,
    anchor,
    capture(top: number) {
      scroller.scrollTop = top;
      anchor.capture(scroller, rowIds, true);
    },
    // The scroll event that the anchor's own correction fires makes the list
    // capture again where it now is.
    recapture() {
      anchor.capture(scroller, rowIds, true);
    },
    // A remount scrolls to the saved row's requested position.
    land(requested: number) {
      scroller.scrollTop = requested;
      anchor.land(scroller, rowIds, scroller.scrollTop - requested);
    },
    resize(height: number) {
      contentHeight = height;
      scroller.scrollTop = scrollTop;
    },
    row(...children: Element[]) {
      const row = document.createElement("div");
      row.id = `reading-row-${rowIds.length}`;
      row.className = "transcript-list__item";
      row.append(...children);
      scroller.append(row);
      rowIds.push(row.id);
    },
    box(tag: string, layout: Box) {
      const element = document.createElement(tag);
      element.getBoundingClientRect = () =>
        new DOMRect(0, layout.top - scrollTop, 160, layout.height);
      return element;
    },
  };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("transcript reading anchor", () => {
  it("stays on a continuation when a later block of the same message grows", () => {
    const view = fixture();
    const image = { top: 400, height: 70 };
    const following = { top: 490, height: 80 };
    view.row(
      view.box("article", { top: 100, height: 120 }),
      view.box("article", { top: 250, height: 140 }),
      view.box("article", image),
    );
    view.row(view.box("article", following));
    view.capture(300);

    image.height += 90;
    following.top += 90;
    view.anchor.restore(view.scroller);

    expect(view.scroller.scrollTop).toBe(300);
  });

  it("stays on a tall image when a shorter preview on its line grows", () => {
    const view = fixture();
    const short = { top: 250, height: 28 };
    const nextLine = { top: 380, height: 100 };
    const body = view.box("aside", { top: 190, height: 300 });
    const gallery = document.createElement("div");
    gallery.className = "transcript-work-phase-group__images";
    gallery.append(
      view.box("button", { top: 250, height: 120 }),
      view.box("button", short),
      view.box("button", nextLine),
    );
    body.append(gallery);
    view.row(body);
    view.capture(300);

    short.height = 175;
    nextLine.top += 55;
    view.anchor.restore(view.scroller);

    expect(view.scroller.scrollTop).toBe(300);
  });

  it("restores from the reader's position before the browser clamped it", () => {
    const view = fixture();
    const content = { top: 720, height: 100 };
    view.row(view.box("article", content));
    view.capture(700);

    content.top -= 250;
    view.resize(800);
    expect(view.scroller.scrollTop).toBe(600);
    view.anchor.restore(view.scroller);
    expect(view.scroller.scrollTop).toBe(450);
  });

  // Images now follow the column width, so dragging the pane resizes the
  // content above the reader by a fractional amount on every frame. Each
  // correction lands on a whole pixel; the remainder must not build up.
  function replaySnappedLayout(snap: "floor" | "round", deltas: number[], echo = false) {
    document.body.replaceChildren();
    const view = fixture(snap === "floor" ? Math.floor : Math.round);
    const above = { top: 100, height: 300.4 };
    const reading = { top: 400.4, height: 300 };
    view.row(view.box("article", above));
    view.row(view.box("article", reading));
    view.capture(380);
    const start = reading.top - view.scroller.scrollTop;
    let contentHeight = 1_100;
    for (const [step, delta] of deltas.entries()) {
      if (above.height + delta < 20) continue;
      above.height += delta;
      reading.top += delta;
      contentHeight += delta;
      view.resize(contentHeight);
      view.anchor.restore(view.scroller);
      if (echo) view.recapture();
      const drift = reading.top - view.scroller.scrollTop - start;
      expect({ step, drift: Math.abs(drift) < 1 ? "held" : drift }).toEqual({ step, drift: "held" });
    }
  }

  // A one-way pane drag: each 8px width step grows the content above by
  // 1.4px. The old restore kept 0.4px per step, 5px after a dozen steps.
  it("holds the reading line through a one-way drag whose corrections snap down", () => {
    replaySnappedLayout("floor", Array.from({ length: 12 }, () => 1.4));
  });

  // Outside a sidebar drag the list handles the correction's scroll event
  // and captures the same block again, which used to drop the remainder.
  it("holds the reading line when each correction's scroll event captures the same block again", () => {
    replaySnappedLayout("floor", Array.from({ length: 12 }, () => 1.4), true);
  });

  it("holds the reading line through a drag that shrinks the content above by a fraction", () => {
    replaySnappedLayout("round", Array.from({ length: 12 }, () => -2.4));
  });

  it("holds the reading line through fractional layout changes with snapped scrolling", () => {
    fc.assert(fc.property(
      fc.constantFrom<"floor" | "round">("floor", "round"),
      fc.array(fc.integer({ min: -1_600, max: 1_600 }).map((value) => value / 100), {
        minLength: 1,
        maxLength: 40,
      }),
      fc.boolean(),
      (snap, deltas, echo) => replaySnappedLayout(snap, deltas, echo),
    ));
  });

  // A remounted thread scrolls to its saved row and Chromium rounds that
  // scroll to a whole pixel. When a lazy font or a measured row above then
  // moves the content, the correction must aim at the requested position:
  // starting from the rounded one let two roundings add up to 0.84px. The
  // anchor ignores shifts under a pixel, so between corrections the reader
  // stays under a pixel from the request, and a correction lands within
  // one rounding of it.
  it("corrects toward a remount's requested position, not the pixel it rounded to", () => {
    const view = fixture(Math.round);
    const above = { top: 100, height: 300.4 };
    const reading = { top: 400.4, height: 300 };
    view.row(view.box("article", above));
    view.row(view.box("article", reading));
    view.land(380.4);
    expect(view.scroller.scrollTop).toBe(380);

    // Requested 381.7 rounds to 382. Starting from 380 aimed at 381.3,
    // which rounds to 381 and left the reader 0.7px low.
    above.height += 1.3;
    reading.top += 1.3;
    view.anchor.restore(view.scroller);
    expect(view.scroller.scrollTop).toBe(382);
  });

  it("keeps a remount's requested reading position through later snapped corrections", () => {
    fc.assert(fc.property(
      fc.integer({ min: 38_000, max: 60_000 }).map((value) => value / 100),
      fc.array(fc.integer({ min: -1_600, max: 1_600 }).map((value) => value / 100), {
        minLength: 1,
        maxLength: 20,
      }),
      fc.boolean(),
      (requested, deltas, echo) => {
        document.body.replaceChildren();
        const view = fixture(Math.round);
        const above = { top: 100, height: 300.4 };
        const reading = { top: 400.4, height: 300 };
        view.row(view.box("article", above));
        view.row(view.box("article", reading));
        view.land(requested);
        const start = reading.top - requested;
        let contentHeight = 1_100;
        for (const [step, delta] of deltas.entries()) {
          if (above.height + delta < 20) continue;
          above.height += delta;
          reading.top += delta;
          contentHeight += delta;
          view.resize(contentHeight);
          const scrolled = view.scroller.scrollTop;
          view.anchor.restore(view.scroller);
          const corrected = view.scroller.scrollTop !== scrolled;
          if (echo) view.recapture();
          const drift = reading.top - view.scroller.scrollTop - start;
          // A request on an exact half pixel rounds a full half away; the
          // epsilon absorbs the float sums that land it a hair past.
          const held = corrected ? Math.abs(drift) <= 0.5 + 1e-9 : Math.abs(drift) < 1;
          expect({ step, corrected, drift: held ? "held" : drift }).toEqual({ step, corrected, drift: "held" });
        }
      },
    ));
  });
});
