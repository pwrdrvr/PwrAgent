import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  SLASH_PICKER_TABS,
  resolveSlashPickerTab,
  slashPickerKeyAction,
  type SlashPickerTab,
} from "../slash-picker-tabs";

const tab = fc.constantFrom<SlashPickerTab>(...SLASH_PICKER_TABS);
const counts = fc.record({ commands: fc.nat({ max: 3 }), prompts: fc.nat({ max: 3 }), recent: fc.nat({ max: 3 }) });
const query = fc.constantFrom("", "s", "scal");

describe("which / picker tab shows", () => {
  it("never shows an empty tab for a query some tab matches", () => {
    fc.assert(fc.property(fc.option(tab, { nil: undefined }), query, counts, (chosen, typed, rows) => {
      const shown = resolveSlashPickerTab(chosen, typed, rows);
      const anyMatch = SLASH_PICKER_TABS.some((each) => rows[each] > 0);
      if (typed !== "" && anyMatch) expect(rows[shown]).toBeGreaterThan(0);
    }));
  });

  it("falls back to the first tab with a match, in tab order", () => {
    fc.assert(fc.property(fc.option(tab, { nil: undefined }), counts, (chosen, rows) => {
      fc.pre(chosen === undefined || rows[chosen] === 0);
      const first = SLASH_PICKER_TABS.find((each) => rows[each] > 0);
      fc.pre(first !== undefined);
      expect(resolveSlashPickerTab(chosen, "s", rows)).toBe(first);
    }));
  });

  it("keeps the tab the operator chose while nothing is typed, even empty", () => {
    fc.assert(fc.property(tab, counts, (chosen, rows) => {
      expect(resolveSlashPickerTab(chosen, "", rows)).toBe(chosen);
    }));
  });

  it("keeps a chosen tab that has rows, whatever is typed", () => {
    fc.assert(fc.property(tab, query, counts, (chosen, typed, rows) => {
      fc.pre(rows[chosen] > 0);
      expect(resolveSlashPickerTab(chosen, typed, rows)).toBe(chosen);
    }));
  });
});

const key = fc.record({
  key: fc.constantFrom("ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Enter", "Tab", "a"),
  altKey: fc.boolean(),
  ctrlKey: fc.boolean(),
  metaKey: fc.boolean(),
  shiftKey: fc.boolean(),
});

describe("keys on the open / picker", () => {
  it("moves one tab per arrow only while nothing is typed or follows the caret, and never past either end", () => {
    fc.assert(fc.property(key, query, fc.boolean(), tab, fc.boolean(), (event, typed, atEnd, current, tabHasOptions) => {
      const action = slashPickerKeyAction({ event, query: typed, atEnd, tab: current, tabHasOptions });
      const plain = !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
      const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
      if (action?.type === "switch") {
        expect(plain && horizontal && typed === "" && atEnd).toBe(true);
        const step = SLASH_PICKER_TABS.indexOf(action.tab) - SLASH_PICKER_TABS.indexOf(current);
        expect(step).toBe(event.key === "ArrowRight" ? 1 : -1);
      }
      // With text after `/` or after the caret (`/|review foo`), ← and →
      // are the caret's again.
      if (horizontal && (typed !== "" || !atEnd)) expect(action).toBeUndefined();
      // Arrows with nothing typed or after the caret are always claimed, so
      // the caret never jumps in front of `/` and closes the picker.
      if (horizontal && plain && typed === "" && atEnd) expect(action).toBeDefined();
    }));
  });

  it("claims Enter, ↑ and ↓ on an empty tab, and leaves Tab and Shift+Enter alone", () => {
    fc.assert(fc.property(key, tab, (event, current) => {
      fc.pre(event.key !== "ArrowLeft" && event.key !== "ArrowRight");
      const action = slashPickerKeyAction({ event, query: "s", atEnd: true, tab: current, tabHasOptions: false });
      const modified = event.altKey || event.ctrlKey || event.metaKey;
      const claims = !modified && (
        (event.key === "Enter" && !event.shiftKey) || event.key === "ArrowUp" || event.key === "ArrowDown"
      );
      expect(action?.type === "consume").toBe(claims);
    }));
  });

  it("leaves every key but the arrows to the list when the tab has rows", () => {
    fc.assert(fc.property(key, query, tab, (event, typed, current) => {
      fc.pre(event.key !== "ArrowLeft" && event.key !== "ArrowRight");
      expect(slashPickerKeyAction({ event, query: typed, atEnd: true, tab: current, tabHasOptions: true })).toBeUndefined();
    }));
  });
});
