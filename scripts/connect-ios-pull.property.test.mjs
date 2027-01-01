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
