import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REVEAL_HIGHLIGHT_MS, flashRevealed } from "../settings-reveal";

afterEach(() => {
  vi.useRealTimers();
});

describe("flashRevealed", () => {
  it("restarts the outline on a second reveal instead of letting the first timer clear it", () => {
    vi.useFakeTimers();
    const element = document.createElement("div");
    flashRevealed(element);
    vi.advanceTimersByTime(REVEAL_HIGHLIGHT_MS - 400);
    flashRevealed(element);
    vi.advanceTimersByTime(800);
    expect(element).toHaveAttribute("data-search-revealed");
    vi.advanceTimersByTime(REVEAL_HIGHLIGHT_MS);
    expect(element).not.toHaveAttribute("data-search-revealed");
  });
});
