import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  QUESTIONNAIRE_HOTKEY_LIMIT,
  questionnaireHotkey,
  questionnaireHotkeyIndex,
  type QuestionnaireHotkeyEvent,
} from "../questionnaire-hotkeys";

const keyEvent = fc.record({
  key: fc.oneof(
    fc.constantFrom("0", "1", "2", "5", "9", "!", "@", "a", "Enter", "Digit1", "10", "١"),
    fc.string({ maxLength: 2 }),
  ),
  altKey: fc.boolean(),
  ctrlKey: fc.boolean(),
  metaKey: fc.boolean(),
  repeat: fc.boolean(),
  defaultPrevented: fc.boolean(),
  isComposing: fc.boolean(),
}) satisfies fc.Arbitrary<QuestionnaireHotkeyEvent>;

describe("questionnaireHotkeyIndex", () => {
  it("picks option n for a plain press of digit n, and nothing else", () => {
    fc.assert(
      fc.property(keyEvent, fc.integer({ min: 0, max: 14 }), (event, optionCount) => {
        // Shift is no chord: AZERTY types its digits with it.
        const plain = !event.altKey && !event.ctrlKey && !event.metaKey
          && !event.repeat && !event.defaultPrevented && !event.isComposing;
        const digits = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];
        const position = digits.indexOf(event.key);
        const expected = plain && position >= 0 && position < optionCount ? position : undefined;
        expect(questionnaireHotkeyIndex(event, optionCount)).toBe(expected);
      }),
    );
  });

  it("labels only the first nine options with their key", () => {
    expect(Array.from({ length: 11 }, (_, index) => questionnaireHotkey(index))).toEqual([
      "1", "2", "3", "4", "5", "6", "7", "8", "9", undefined, undefined,
    ]);
    expect(QUESTIONNAIRE_HOTKEY_LIMIT).toBe(9);
  });
});
