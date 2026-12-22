import { vi } from "vitest";

/**
 * jsdom 31.3 runs animation frames, focus fixup and media query changes from
 * one rendering loop per window, and the loop starts its next update with
 * `setTimeout`. A test that fakes the clock fakes that timer too. If the test
 * restores real timers before the fake one fires, the loop keeps waiting for
 * it, and no later test in the window gets another frame. Rule: whatever DOM
 * work a test does under fake timers, frames still run once real timers
 * return.
 *
 * A stalled loop fails every later check in its window, so each kind of work
 * is checked in a test file, and so a window, of its own.
 */
export async function framesRunAfterFakeTimedWork(work: () => void): Promise<boolean> {
  vi.useFakeTimers();
  try {
    work();
  } finally {
    vi.useRealTimers();
  }
  return await new Promise<boolean>((resolve) => {
    const timeout = setTimeout(() => resolve(false), 250);
    window.requestAnimationFrame(() => {
      clearTimeout(timeout);
      resolve(true);
    });
  });
}
