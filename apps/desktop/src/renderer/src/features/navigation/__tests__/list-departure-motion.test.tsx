import { afterEach, describe, expect, it, vi } from "vitest";
import { LIST_CHOREOGRAPHY_TIMING } from "../list-choreography";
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
});
