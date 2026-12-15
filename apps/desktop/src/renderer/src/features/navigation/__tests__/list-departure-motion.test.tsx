import { afterEach, describe, expect, it, vi } from "vitest";
import { LIST_CHOREOGRAPHY_TIMING, MAX_STAGGERED_DEPARTURES, departureDelayMs } from "../list-choreography";
import { departListRows } from "../list-departure-motion";

function rect(top: number, height: number): DOMRect {
  return { top, bottom: top + height, left: 0, right: 300, width: 300, height, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
}

function row(threadKey: string, top: number): HTMLElement {
  const element = document.createElement("div");
  element.dataset.threadRowKey = `row:${threadKey}`;
  element.dataset.threadKey = threadKey;
  element.getBoundingClientRect = () => rect(top, 40);
  return element;
}

const originalAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");

afterEach(() => {
  document.body.textContent = "";
  if (originalAnimate) Object.defineProperty(HTMLElement.prototype, "animate", originalAnimate);
  else delete (HTMLElement.prototype as { animate?: unknown }).animate;
});

describe("departListRows", () => {
  it("sends an envelope only for a leaving row the operator can see", () => {
    // jsdom has no Web Animations; a stub lets the envelope path run.
    const animate = vi.fn(() => ({ onfinish: null, oncancel: null }) as unknown as Animation);
    Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, writable: true, value: animate });
    const sidebar = document.createElement("aside");
    sidebar.className = "sidebar";
    const container = document.createElement("div");
    container.getBoundingClientRect = () => rect(0, 200);
    const visible = row("visible", 40);
    const below = row("below", 900);
    container.append(visible, below);
    sidebar.append(container);
    document.body.append(sidebar);

    departListRows(container, ["visible", "below"], {
      timing: LIST_CHOREOGRAPHY_TIMING,
      reasons: new Map([["visible", "progress"], ["below", "progress"]]),
      progressTarget: null,
    });

    expect(sidebar.querySelectorAll(".list-envelope")).toHaveLength(1);
    // Both leave their slots; only the visible one flies.
    expect(visible.hasAttribute("data-list-departing")).toBe(true);
    expect(below.hasAttribute("data-list-departing")).toBe(true);
  });

  it("staggers only the envelopes it sends, and caps the stagger for a bulk departure", () => {
    const animate = vi.fn((_keyframes: Keyframe[], _options?: KeyframeAnimationOptions) => ({ onfinish: null, oncancel: null }) as unknown as Animation);
    Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, writable: true, value: animate });
    vi.useFakeTimers();
    try {
      const sidebar = document.createElement("aside");
      sidebar.className = "sidebar";
      const container = document.createElement("div");
      container.getBoundingClientRect = () => rect(0, 4_000);
      // Off-screen rows first: they leave without an envelope and wait for none.
      const keys = Array.from({ length: 40 }, (_, index) => `row${index}`);
      const rows = keys.map((key, index) => row(key, index < 10 ? -1_000 - index * 40 : index * 40));
      container.append(...rows);
      sidebar.append(container);
      document.body.append(sidebar);

      departListRows(container, keys, { timing: LIST_CHOREOGRAPHY_TIMING, reasons: new Map(), progressTarget: null });

      const delays = animate.mock.calls.map(([, options]) => Number(options?.delay ?? 0));
      expect(Math.min(...delays)).toBe(0);
      expect(Math.max(...delays)).toBe(departureDelayMs(MAX_STAGGERED_DEPARTURES - 1, LIST_CHOREOGRAPHY_TIMING));
    } finally {
      vi.useRealTimers();
    }
  });
});
