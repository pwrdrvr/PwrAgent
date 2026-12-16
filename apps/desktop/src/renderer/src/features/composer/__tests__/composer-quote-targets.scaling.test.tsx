import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { registerComposerQuoteTarget, useQuoteTargetForThread } from "../composer-quote-targets";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/**
 * Thread lookups made while `cards` Star Map cards mount: each card's
 * transcript subscribes to its own thread, then each card's composer
 * registers. Every wake reads the registry once, so this counts wakes.
 */
function lookupsWhileMounting(cards: number): number {
  const keys = Array.from({ length: cards }, (_, index) => `scale:${cards}:${index}`);
  for (const key of keys) renderHook(() => useQuoteTargetForThread(key));
  const get = vi.spyOn(Map.prototype, "get");
  const unregister: Array<() => void> = [];
  act(() => {
    for (const key of keys) unregister.push(registerComposerQuoteTarget(key, () => true));
  });
  const lookups = get.mock.calls.filter(([key]) => typeof key === "string" && key.startsWith(`scale:${cards}:`)).length;
  get.mockRestore();
  act(() => {
    for (const leave of unregister) leave();
  });
  cleanup();
  return lookups;
}

// A composer coming or going wakes only the transcripts showing its thread.
// Waking every transcript made N cards mounting cost N² lookups: 4× the cards
// was 16× the work. Linear work keeps the ratio near 4.
it("wakes only its own thread's transcripts as cards mount", () => {
  const small = lookupsWhileMounting(10);
  const large = lookupsWhileMounting(40);
  // Before the fix this measured 12.6 (quadratic); linear work measures ~4.
  expect(large / small, `${small} lookups for 10 cards, ${large} for 40`).toBeLessThan(6);
});
