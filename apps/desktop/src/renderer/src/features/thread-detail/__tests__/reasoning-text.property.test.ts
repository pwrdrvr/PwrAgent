import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerThreadReasoningEntry } from "@pwragent/shared/contracts/normalized-app-server";
import {
  cutReasoningTail,
  joinReasoningParts,
  normalizeReasoningPart,
  selectReasoningLiveTail,
} from "../reasoning-text";

// Streamed thought parts: words, markdown emphasis, and the separators
// backends leave attached (ACP keeps trailing "\n\n", Codex can lead with one).
const partArb = fc.string({
  maxLength: 40,
  unit: fc.constantFrom("a", "b", "**", " ", "\t", "\n", "\n\n", "\r\n", " "),
});
const partsArb = fc.array(partArb, { maxLength: 6 });

function reasoningEntry(summary: string[], content: string[]): AppServerThreadReasoningEntry {
  return {
    type: "reasoning",
    id: "reason-property",
    status: "in_progress",
    summary,
    content,
  };
}

function nonWhitespace(text: string): string {
  return text.replace(/\s+/gu, "");
}

function hasBlankEdge(text: string): boolean {
  return /\s$/u.test(text) || /^[^\S\n]*\n/u.test(text);
}

describe("reasoning text helpers", () => {
  it("renders an ACP thought whose chunk ends in a blank line without a trailing blank line", () => {
    // The screenshot's counterexample: an Antigravity thought part arrives as
    // "…catamaran hulls.\n\n" and pre-wrap painted the blank line.
    expect(joinReasoningParts(["Preparing a comparison.\n\n", "\n\nChecking catamaran hulls.\n\n"]))
      .toBe("Preparing a comparison.\n\nChecking catamaran hulls.");
    expect(joinReasoningParts([" \n", "\n\n"])).toBe("");
    expect(normalizeReasoningPart("\n\n    indented code\n")).toBe("    indented code");
  });

  it("joins parts with no blank edges, dropping only whitespace and keeping order", () => {
    fc.assert(
      fc.property(partsArb, (parts) => {
        const joined = joinReasoningParts(parts);
        expect(hasBlankEdge(joined)).toBe(false);
        expect(nonWhitespace(joined)).toBe(nonWhitespace(parts.join("")));
      }),
    );
  });

  it("selects the same live tail as cutting the whole joined thought", () => {
    fc.assert(
      fc.property(partsArb, partsArb, fc.integer({ min: 1, max: 60 }), (summary, content, maxChars) => {
        const entry = reasoningEntry(summary, content);
        const source = summary.some((part) => /\S/u.test(part)) ? summary : content;
        const full = joinReasoningParts(source);
        const tail = selectReasoningLiveTail(entry, maxChars);
        expect(tail).toBe(cutReasoningTail(full, maxChars));
        expect(tail.length).toBeLessThanOrEqual(maxChars);
        expect(full.endsWith(tail)).toBe(true);
        expect(hasBlankEdge(tail)).toBe(false);
        if (nonWhitespace(full.slice(-maxChars)) !== "") {
          expect(tail).not.toBe("");
        }
      }),
    );
  });

  it("starts a cut tail at the first paragraph break inside the budget", () => {
    const entry = reasoningEntry([], ["First paragraph.\n\nSecond paragraph.\n\nThird."]);
    expect(selectReasoningLiveTail(entry, 30)).toBe("Second paragraph.\n\nThird.");
    expect(selectReasoningLiveTail(entry, 10)).toBe("Third.");
    expect(selectReasoningLiveTail(entry, 400)).toBe("First paragraph.\n\nSecond paragraph.\n\nThird.");
  });
});
