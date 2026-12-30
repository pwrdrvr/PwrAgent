// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { hardenSubframe } from "../subframe-hardening";

vi.mock("electron", () => ({ contextBridge: { executeInMainWorld: vi.fn() } }));

it("guards new-window gestures in subframes, including SVG marks and closed roots", () => {
  hardenSubframe();
  document.body.innerHTML = '<svg><a xlink:href="#local"><rect /></a></svg><div></div>';
  const shadow = document.querySelector("div")!.attachShadow({ mode: "closed" });
  shadow.innerHTML = '<a href="#local">Text</a>';
  for (const target of [document.querySelector("rect")!, shadow.querySelector("a")!]) {
    for (const gesture of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { button: 1 }]) {
      const event = new MouseEvent("button" in gesture ? "auxclick" : "click", {
        ...gesture, composed: true, bubbles: true, cancelable: true,
      });
      target.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
  }
});
