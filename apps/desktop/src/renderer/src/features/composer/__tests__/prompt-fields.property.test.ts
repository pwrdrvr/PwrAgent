import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  firstPromptField,
  promptFieldKeyAction,
  promptFields,
  type PromptField,
} from "../prompt-fields";

// Prompt text built from pieces, so fields, near-fields and braces mix.
const piece = fc.constantFrom(
  "Review ", "{{branch}}", "{{ pr number }}", " and ", "{{}}", "{{ }}", "{", "}}", "{{a\nb}}", "{{x}}", "{{{y}}}", "\n", "$",
);
const promptText = fc.array(piece, { maxLength: 10 }).map((pieces) => pieces.join(""));

/** Oracle: every `{{…}}` with a non-blank one-line brace-free name, scanned by hand, left to right. */
function oracleFields(text: string): PromptField[] {
  const fields: PromptField[] = [];
  let from = 0;
  for (;;) {
    const open = text.indexOf("{{", from);
    if (open < 0) return fields;
    const close = text.indexOf("}}", open + 2);
    if (close < 0) return fields;
    const inner = text.slice(open + 2, close);
    if (!inner.includes("{") && !inner.includes("\n") && inner.trim() && inner.length <= 80) {
      fields.push({ start: open, end: close + 2, name: inner.trim() });
      from = close + 2;
    } else {
      from = open + 1;
    }
  }
}

const tab = { key: "Tab" };
const shiftTab = { key: "Tab", shiftKey: true };

describe("{{field}} parsing", () => {
  it("finds the same fields as a hand scan", () => {
    fc.assert(fc.property(promptText, (text) => {
      expect(promptFields(text)).toEqual(oracleFields(text));
    }));
  });
});

describe("Tab through a prompt's fields", () => {
  it("selects the nearest field after the selection, or before it with Shift, and only fields", () => {
    fc.assert(fc.property(promptText, fc.nat(), fc.nat({ max: 6 }), fc.boolean(), (text, rawStart, width, back) => {
      const selectionStart = rawStart % (text.length + 1);
      const selectionEnd = Math.min(text.length, selectionStart + width);
      const action = promptFieldKeyAction({ event: back ? shiftTab : tab, active: true, text, selectionStart, selectionEnd });
      const fields = oracleFields(text);
      const expected = back
        ? fields.filter((field) => field.end <= selectionStart).at(-1)
        : fields.find((field) => field.start >= selectionEnd);
      expect(action).toEqual(expected ? { type: "select", field: expected } : { type: "finish" });
    }));
  });

  it("never traps focus: Tab without typing finishes after visiting each field once", () => {
    fc.assert(fc.property(promptText, (text) => {
      const fields = oracleFields(text);
      let selection = { start: 0, end: 0 };
      const visited: number[] = [];
      for (let press = 0; press <= fields.length; press += 1) {
        const action = promptFieldKeyAction({ event: tab, active: true, text, selectionStart: selection.start, selectionEnd: selection.end });
        if (action?.type !== "select") {
          expect(action).toEqual({ type: "finish" });
          expect(visited).toEqual(fields.map((field) => field.start));
          return;
        }
        visited.push(action.field.start);
        selection = { start: action.field.start, end: action.field.end };
      }
      throw new Error("Tab kept selecting fields past the last one");
    }));
  });

  it("fills every field in order when each is typed over, then lets Tab go", () => {
    fc.assert(fc.property(promptText, fc.array(fc.constantFrom("main", "", "42", "x y"), { minLength: 12, maxLength: 12 }), (original, values) => {
      const total = oracleFields(original).length;
      let text = original;
      let field = firstPromptField(text, 0, text.length);
      let filled = 0;
      while (field) {
        const value = values[filled % values.length]!;
        text = `${text.slice(0, field.start)}${value}${text.slice(field.end)}`;
        filled += 1;
        const caret = field.start + value.length;
        const action = promptFieldKeyAction({ event: tab, active: true, text, selectionStart: caret, selectionEnd: caret });
        field = action?.type === "select" ? action.field : undefined;
        if (!field) expect(action).toEqual({ type: "finish" });
      }
      expect(filled).toBe(total);
    }));
  });

  it("leaves every key alone when no prompt's fields are being filled, and other keys always", () => {
    fc.assert(fc.property(
      promptText,
      fc.record({
        key: fc.constantFrom("Tab", "Enter", "a", "ArrowRight"),
        altKey: fc.boolean(),
        ctrlKey: fc.boolean(),
        metaKey: fc.boolean(),
        shiftKey: fc.boolean(),
      }),
      fc.boolean(),
      (text, event, active) => {
        const action = promptFieldKeyAction({ event, active, text, selectionStart: 0, selectionEnd: 0 });
        const plainTab = event.key === "Tab" && !event.altKey && !event.ctrlKey && !event.metaKey;
        if (!active || !plainTab) expect(action).toBeUndefined();
        else expect(action).toBeDefined();
      },
    ));
  });
});
