import { afterEach, expect, it, vi } from "vitest";

/**
 * jsdom 31.3 runs animation frames, focus fixup and media query changes from
 * one rendering loop, and the loop starts its next update with `setTimeout`.
 * A test that fakes the clock fakes that timer too. If the test restores real
 * timers before the fake one fires, the loop keeps waiting for it, and no
 * later test in the window gets another frame. Rule: whatever DOM work a test
 * does under fake timers, frames still run once real timers return.
 */

async function nextFrameRuns(): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const timeout = setTimeout(() => resolve(false), 250);
    window.requestAnimationFrame(() => {
      clearTimeout(timeout);
      resolve(true);
    });
  });
}

const schedulingWork = {
  // A mounted `prefers-color-scheme` list makes every DOM change re-check it.
  "a media query style update": () => {
    window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {});
    document.body.append(document.createElement("div"));
  },
  // Removing the focused element asks the loop to move focus.
  "a focus fixup": () => {
    const input = document.createElement("input");
    document.body.append(input);
    input.focus();
    input.remove();
  },
} as const;

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

it.each(Object.keys(schedulingWork) as Array<keyof typeof schedulingWork>)(
  "keeps animation frames running after %s under fake timers",
  async (work) => {
    vi.useFakeTimers();
    schedulingWork[work]();
    vi.useRealTimers();

    expect(await nextFrameRuns()).toBe(true);
  },
);
