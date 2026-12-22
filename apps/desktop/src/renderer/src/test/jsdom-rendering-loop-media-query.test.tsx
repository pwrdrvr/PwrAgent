import { afterEach, expect, it } from "vitest";
import { framesRunAfterFakeTimedWork } from "./jsdom-rendering-loop";

afterEach(() => {
  document.body.replaceChildren();
});

it("keeps animation frames running after a media query style update under fake timers", async () => {
  const framesRun = await framesRunAfterFakeTimedWork(() => {
    // A mounted `prefers-color-scheme` list makes every DOM change re-check it.
    window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {});
    document.body.append(document.createElement("div"));
  });

  expect(framesRun).toBe(true);
});
