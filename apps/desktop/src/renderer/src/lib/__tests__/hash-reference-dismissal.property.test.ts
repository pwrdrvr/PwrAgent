import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  dismissHashReference,
  isHashReferenceDismissed,
  reconcileHashReferenceDismissal,
  type HashReferenceDismissal,
} from "../hash-reference-dismissal";
import { findHashReferenceTrigger } from "../hash-references";

type Edit =
  | { kind: "type"; character: string }
  | { kind: "backspace" }
  | { kind: "caret"; position: number }
  | { kind: "escape" };

/**
 * Replays an operator's keystrokes, caret moves and Escape presses through
 * the composer's `#` dismissal, next to a model that names each `#` by the
 * character it is rather than its offset.
 *
 * The promise: Escape closes the popover for the `#` the caret is in, it
 * stays closed while the operator types and edits inside that reference,
 * and it ends once the caret leaves the reference or the `#` is deleted —
 * coming back later shows the popover again.
 */
function replay(start: string, edits: readonly Edit[]) {
  let nextId = 0;
  let characters = [...start].map((character) => ({ character, id: nextId++ }));
  let caret = characters.length;
  let dismissal: HashReferenceDismissal | undefined;
  let dismissedId: number | undefined;
  const steps: { text: string; caret: number; expected: boolean; actual: boolean }[] = [];

  for (const edit of edits) {
    if (edit.kind === "type") {
      characters = [
        ...characters.slice(0, caret),
        { character: edit.character, id: nextId++ },
        ...characters.slice(caret),
      ];
      caret += 1;
    } else if (edit.kind === "backspace" && caret > 0) {
      characters = [...characters.slice(0, caret - 1), ...characters.slice(caret)];
      caret -= 1;
    } else if (edit.kind === "caret") {
      caret = edit.position % (characters.length + 1);
    }

    const text = characters.map(({ character }) => character).join("");
    const trigger = findHashReferenceTrigger(text, caret);
    const triggerId = trigger ? characters[trigger.start]?.id : undefined;
    if (edit.kind === "escape" && trigger) {
      dismissal = dismissHashReference(trigger);
      dismissedId = triggerId;
    }
    // The caret left the dismissed `#`, or that `#` is gone.
    if (triggerId === undefined || triggerId !== dismissedId) {
      dismissedId = undefined;
    }
    dismissal = reconcileHashReferenceDismissal(dismissal, trigger);
    steps.push({
      text,
      caret,
      expected: dismissedId !== undefined,
      actual: isHashReferenceDismissed(dismissal, trigger),
    });
  }
  return steps;
}

describe("hash reference dismissal properties", () => {
  const edit: fc.Arbitrary<Edit> = fc.oneof(
    fc.constantFrom(..."#ab #c( )\n").map((character) => ({ kind: "type" as const, character })),
    fc.constant({ kind: "backspace" as const }),
    fc.nat({ max: 40 }).map((position) => ({ kind: "caret" as const, position })),
    fc.constant({ kind: "escape" as const }),
  );

  it("stays closed exactly while the caret stays in the dismissed `#`", () => {
    fc.assert(fc.property(
      fc.constantFrom("", "Fix #fac", "see (#ab) #c"),
      fc.array(edit, { minLength: 6, maxLength: 30, size: "max" }),
      (start, edits) => {
        for (const step of replay(start, edits)) {
          expect(step.actual, JSON.stringify(step)).toBe(step.expected);
        }
      },
    ));
  });

  it("stays closed while the operator types on after Escape", () => {
    const steps = replay("Fix #Factory", [
      { kind: "escape" },
      { kind: "type", character: " " },
      { kind: "type", character: "p" },
    ]);
    expect(steps.map(({ actual }) => actual)).toEqual([true, true, true]);
  });

  it("stays closed while backspacing inside the reference (shrunk counterexample)", () => {
    // Keyed on the whole trigger, deleting the `c` of `#c` ended the dismissal.
    const steps = replay("see (#ab) #c", [
      { kind: "caret", position: 12 },
      { kind: "escape" },
      { kind: "backspace" },
    ]);
    expect(steps.map(({ actual }) => actual)).toEqual([false, true, true]);
  });

  it("reopens once the caret leaves the reference and comes back", () => {
    const steps = replay("Fix #Factory", [
      { kind: "escape" },
      { kind: "caret", position: 2 },
      { kind: "caret", position: 12 },
    ]);
    expect(steps.map(({ actual }) => actual)).toEqual([true, false, false]);
  });

  it("reopens for a `#` retyped after the dismissed one was deleted", () => {
    const steps = replay("Fix #", [
      { kind: "escape" },
      { kind: "backspace" },
      { kind: "type", character: "#" },
    ]);
    expect(steps.map(({ actual }) => actual)).toEqual([true, false, false]);
  });
});
