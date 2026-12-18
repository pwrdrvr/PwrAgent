import fc from "fast-check";
import { expect, it } from "vitest";
import { nextRovingIndex, type RovingOrientation } from "../roving-index";

/*
 * Rule (WAI-ARIA tabs and radio group, PWR-549 P1-09): arrow keys move a
 * composite's selection and focus together and wrap at either end; Home and
 * End go to the first and last member. Horizontal widgets answer Left/Right,
 * vertical ones Up/Down, and `both` (a radio group) all four. Any other key
 * leaves the index alone, and the helper says so by returning undefined.
 *
 * The oracle is a reference roving model, replayed one key at a time. The
 * components that use this helper are checked against the same model with
 * fixed sequences in factory-roving-keyboard.model.test.tsx.
 */

const KEYS = ["ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown", "Home", "End", "a", "Enter", "Tab"] as const;

/** The reference model: where the index goes for one key, or undefined when the key is not handled. */
function modelKey(orientation: RovingOrientation, count: number, current: number, key: string): number | undefined {
  const horizontal = orientation !== "vertical";
  const vertical = orientation !== "horizontal";
  if ((horizontal && key === "ArrowRight") || (vertical && key === "ArrowDown")) return (current + 1) % count;
  if ((horizontal && key === "ArrowLeft") || (vertical && key === "ArrowUp")) return (current - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return undefined;
}

it("follows the roving model for every key sequence, orientation and size", () => {
  fc.assert(
    fc.property(
      fc.constantFrom<RovingOrientation>("horizontal", "vertical", "both"),
      fc.integer({ min: 1, max: 6 }),
      fc.array(fc.constantFrom(...KEYS), { minLength: 1, maxLength: 24 }),
      (orientation, count, keys) => {
        let current = 0;
        keys.forEach((key, step) => {
          const expected = modelKey(orientation, count, current, key);
          expect({ step, key, next: nextRovingIndex(current, count, key, orientation) })
            .toEqual({ step, key, next: expected });
          current = expected ?? current;
        });
      },
    ),
  );
});

it("treats an out-of-range current index as the first member and an empty widget as unhandled", () => {
  expect(nextRovingIndex(-1, 3, "ArrowRight")).toBe(1);
  expect(nextRovingIndex(7, 3, "ArrowLeft")).toBe(2);
  expect(nextRovingIndex(0, 0, "ArrowRight")).toBeUndefined();
});
