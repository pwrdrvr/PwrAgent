import fc from "fast-check";
import { expect, it } from "vitest";
import {
  toThreadReadEntrySummary,
  toThreadReadMessageSummary,
  truncateThreadInspectionText,
  truncateThreadInspectionTextWithFlag,
} from "../app-server/thread-inspection-summaries";

const source = { backend: "codex", threadId: "source" } as const;

it("omits the whole octopus when only its first UTF-16 unit would fit before the ellipsis", () => {
  const prefix = "a".repeat(196);
  expect(truncateThreadInspectionTextWithFlag(prefix + "🐙tail", 200)).toEqual({
    value: prefix + "...",
    truncated: true,
  });
});

it("counts supplementary CJK characters as two units before a split emoji", () => {
  expect(truncateThreadInspectionText("𠮷aa🐙a𠮷", 8)).toBe("𠮷aa...");
});

it("trims normalized whitespace exposed by dropping a split CJK character", () => {
  expect(truncateThreadInspectionText("  한\t\u3000𠮷日本語文", 6)).toBe("한...");
});

it("keeps a complete CJK character at the prefix or full summary limit", () => {
  const text = " \t界\u3000 𠮷日本語文\n";
  expect(truncateThreadInspectionTextWithFlag(text, 7)).toEqual({ value: "界 𠮷...", truncated: true });
  expect(truncateThreadInspectionTextWithFlag(text, 8)).toEqual({ value: "界 𠮷日本語文", truncated: false });
});

it("keeps the longest normalized prefix of whole code points within the compact summary budget", () => {
  fc.assert(fc.property(
    fc.array(fc.constantFrom("a", "界", "𠮷", "か", "한", "é", "🐙", " ", "\r\n", "\t", "\u3000"), {
      minLength: 4, maxLength: 48, size: "max",
    }),
    fc.integer({ min: 3, max: 32 }),
    (tokens, limit) => {
      const text = tokens.join("");
      const normalized = text.trim().split(/\s+/).join(" ");
      const truncated = normalized.length > limit;
      let prefix = "";
      for (const character of normalized) {
        if (prefix.length + character.length > limit - 3) break;
        prefix += character;
      }
      const value = truncated ? prefix.trimEnd() + "..." : normalized;
      expect(truncateThreadInspectionTextWithFlag(text, limit)).toEqual({ value, truncated });
      expect(truncateThreadInspectionText(text, limit)).toBe(value);
      const message = toThreadReadMessageSummary({ id: "m", role: "assistant", text }, limit, source);
      expect(message.text).toBe(value);
      expect(message.truncated).toBe(truncated ? true : undefined);
    },
  ));
});

it("keeps a compact activity error intact at a supplementary CJK boundary", () => {
  const prefix = "界".repeat(197);
  const message = prefix + "日本𠮷tail";
  const activity = toThreadReadEntrySummary({
    type: "activity", id: "a", summary: message, details: [],
    turn: { id: "t", error: { turnId: "t", category: "error", message } },
  }, 200, source);
  expect(activity).toMatchObject({
    summary: prefix + "...",
    turn: { error: { message: prefix + "..." } },
  });
});
