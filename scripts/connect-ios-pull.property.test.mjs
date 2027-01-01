import fc from "fast-check";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { pullEarlier } from "../apps/ios/pull-earlier";

let dom;
afterEach(() => { dom?.window.close(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function fixture() {
  dom = new JSDOM('<main><article>Message</article><textarea></textarea></main>', { pretendToBeVisual: true });
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.useFakeTimers({ toFake: ["performance"] });
  const pane = document.querySelector("main"), node = pane.querySelector("article"), signal = new AbortController();
  let reads = 0, state = "idle", available = true;
  pullEarlier(pane, signal.signal, () => available, value => { state = value; }, () => { reads++; });
  function touch(kind, x = 150, y = 180, count = 1) {
    const event = new window.Event(kind, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "touches", { value: kind === "touchend" ? []
      : Array.from({ length: count }, (_, identifier) => ({ identifier, clientX: x, clientY: y })) });
    node.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  }
  vi.advanceTimersByTime(300);
  return { pane, signal, touch, setAvailable: value => { available = value; }, reads: () => reads, state: () => state };
}

it.each(["horizontal", "short", "return", "multi", "cancel", "editor", "selection", "sheet", "zoom", "edge", "scroll", "long", "abort"])(
  "leaves %s gestures to WebKit without a history request", kind => {
    const f = fixture();
    if (kind === "editor") document.querySelector("textarea").focus();
    if (kind === "selection") window.getSelection().selectAllChildren(document.querySelector("article"));
    if (kind === "sheet") document.body.insertAdjacentHTML("beforeend", "<dialog open></dialog>");
    if (kind === "zoom") window.visualViewport = { scale: 2 };
    if (kind === "scroll") f.pane.scrollTop = 40;
    f.touch("touchstart", kind === "edge" ? 10 : 150);
    if (kind === "long") vi.advanceTimersByTime(501);
    if (kind === "abort") f.signal.abort();
    f.touch("touchmove", kind === "horizontal" ? 260 : 150, kind === "short" ? 220 : 300, kind === "multi" ? 2 : 1);
    if (kind === "return") f.touch("touchmove", 150, 230);
    if (kind === "cancel") f.touch("touchcancel");
    f.touch("touchend");
    expect(f.reads()).toBe(0);
  });

it("requests once only after an armed release, for generated travel and cancellation", () => {
  const f = fixture();
  // A fixed mounted surface; generated operations use the real event listeners.
  fc.assert(fc.property(fc.array(fc.record({ dy: fc.integer({ min: 10, max: 160 }), dx: fc.integer({ min: 0, max: 100 }),
    cancel: fc.boolean(), available: fc.boolean() }), { minLength: 1, maxLength: 30, size: "max" }), moves => {
    for (const { dy, dx, cancel, available } of moves) {
      const before = f.reads();
      f.setAvailable(available);
      f.touch("touchstart");
      f.touch("touchmove", 150 + dx, 180 + dy);
      expect(f.reads()).toBe(before);
      if (cancel) f.touch("touchcancel");
      f.touch("touchend");
      f.touch("touchend");
      expect(f.reads() - before).toBe(Number(available && !cancel && dy >= 96 && dy >= 2 * dx));
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("allows pull when iOS 26.2 leaves visualViewport.scale stale after keyboard dismissal, but still blocks real pinch-zoom", () => {
  const f = fixture();
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: 402 });
  Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, value: 812 });

  // Observed iOS 26.2 post-keyboard state: visualViewport covers 100% of the
  // layout viewport (WKScrollView.zoomScale === 1) while scale stays stuck at
  // Math.fround(812 / 410).
  window.visualViewport = { scale: 1.9804878234863281, width: 402, height: 812, offsetLeft: 0, offsetTop: 0 };
  f.touch("touchstart", 200, 240);
  f.touch("touchmove", 200, 408);
  f.touch("touchend", 200, 408);
  expect(f.reads()).toBe(1);

  // Observed iOS 26.2 real pinch-zoom state: visualViewport shrinks relative to
  // documentElement client dimensions and stays blocked.
  window.visualViewport = { scale: 3.324742078781128, width: 119, height: 241, offsetLeft: 140, offsetTop: 217 };
  f.touch("touchstart", 200, 240);
  f.touch("touchmove", 200, 408);
  f.touch("touchend", 200, 408);
  expect(f.reads()).toBe(1);
});

it("treats non-1 visualViewport.scale as unzoomed only when visual geometry matches the full layout viewport", () => {
  const f = fixture();
  let layoutW = 402, layoutH = 812;
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, get: () => layoutW });
  Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, get: () => layoutH });
  fc.assert(fc.property(
    fc.integer({ min: 320, max: 1400 }),
    fc.integer({ min: 480, max: 1400 }),
    fc.double({ min: 1.02, max: 5, noNaN: true }),
    fc.boolean(),
    fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 2 }), fc.integer({ min: 2, max: 120 })),
    fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 2 }), fc.integer({ min: 2, max: 120 })),
    (w, h, scale, stale, offsetLeft, offsetTop) => {
      layoutW = w;
      layoutH = h;
      const before = f.reads();
      window.visualViewport = stale
        ? { scale, width: w, height: h, offsetLeft, offsetTop }
        : { scale, width: w / scale, height: h / scale, offsetLeft: 0, offsetTop: 0 };
      f.touch("touchstart", 150, 180);
      f.touch("touchmove", 150, 320);
      f.touch("touchend", 150, 320);
      expect(f.reads() - before).toBe(Number(stale && offsetLeft <= 1 && offsetTop <= 1));
    },
  ), { numRuns: Number(process.env.MBT_RUNS ?? 25) });
});
