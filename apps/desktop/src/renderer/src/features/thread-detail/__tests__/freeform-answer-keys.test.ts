import type { KeyboardEvent } from "react";
import { describe, expect, it } from "vitest";
import { isAnswerSubmitKey } from "../freeform-answer-keys";

type KeyCase = {
  key: string;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  composing: boolean;
  repeat: boolean;
};

const booleans = [false, true];
// Every combination: the space is small enough to check exhaustively.
const cases: KeyCase[] = ["Enter", "a", "Tab"].flatMap((key) =>
  booleans.flatMap((shiftKey) =>
    booleans.flatMap((altKey) =>
      booleans.flatMap((metaKey) =>
        booleans.flatMap((ctrlKey) =>
          booleans.flatMap((composing) =>
            booleans.map((repeat) => ({ key, shiftKey, altKey, metaKey, ctrlKey, composing, repeat }))
          )
        )
      )
    )
  )
);

function keyEvent(keyCase: KeyCase): KeyboardEvent<HTMLElement> {
  return {
    key: keyCase.key,
    shiftKey: keyCase.shiftKey,
    altKey: keyCase.altKey,
    metaKey: keyCase.metaKey,
    ctrlKey: keyCase.ctrlKey,
    repeat: keyCase.repeat,
    keyCode: keyCase.composing ? 229 : keyCase.key === "Enter" ? 13 : 0,
    nativeEvent: { isComposing: keyCase.composing },
  } as unknown as KeyboardEvent<HTMLElement>;
}

describe("isAnswerSubmitKey", () => {
  // The composer's rule: only an unmodified Enter outside an IME
  // composition sends. Shift+Enter and Alt+Enter insert a newline, and a held
  // Enter's auto-repeat never answers the question the card moved to.
  it.each(cases)("%o", (keyCase) => {
    const expected = keyCase.key === "Enter"
      && !keyCase.shiftKey
      && !keyCase.altKey
      && !keyCase.metaKey
      && !keyCase.ctrlKey
      && !keyCase.composing
      && !keyCase.repeat;
    expect(isAnswerSubmitKey(keyEvent(keyCase))).toBe(expected);
  });
});
