import { afterEach, expect, it } from "vitest";
import { framesRunAfterFakeTimedWork } from "./jsdom-rendering-loop";

afterEach(() => {
  document.body.replaceChildren();
});

it("keeps animation frames running after a focus fixup under fake timers", async () => {
  const framesRun = await framesRunAfterFakeTimedWork(() => {
    // Removing the focused element asks the loop to move focus.
    const input = document.createElement("input");
    document.body.append(input);
    input.focus();
    input.remove();
  });

  expect(framesRun).toBe(true);
});
