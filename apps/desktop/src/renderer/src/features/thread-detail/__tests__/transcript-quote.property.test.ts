import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  appendQuoteToDraft,
  formatQuoteBlock,
  placeQuotePopover,
  QUOTE_POPOVER_GAP,
  type QuoteBox,
} from "../transcript-quote";

// Lines of Markdown as a selection produces them: prose, list items, fences,
// blank lines, trailing spaces and the odd CRLF from a pasted answer.
const markdownLine = fc.oneof(
  fc.constant(""),
  fc.constant("   "),
  fc.constant("```ts"),
  fc.constant("```"),
  fc.constant("- item"),
  fc.constant("    indented code"),
  fc.constant("> already quoted"),
  // Fences come only from the lines above, which the oracle models; free text
  // stays clear of backticks and tildes so it never opens one.
  fc.string({ maxLength: 12 }).map((text) => text.replace(/[\r\n`~]/gu, "")),
);
const markdown = fc
  .array(markdownLine, { maxLength: 12 })
  .chain((lines) => fc.constantFrom("\n", "\r\n").map((eol) => lines.join(eol)));

/** The quote's content, read back the way a Markdown parser strips `>`. */
function unquote(quote: string): string[] {
  return quote === "" ? [] : quote.split("\n").map((line) => line.replace(/^> ?/u, ""));
}

/**
 * Oracle: trailing spaces off, outer blank lines off, blank runs between
 * blocks to one, every blank line inside a ``` fence kept.
 */
function expectedQuoteLines(source: string): string[] {
  const lines = source.split(/\r?\n|\r/u).map((line) => line.trimEnd());
  const out: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (line.trim() === "") {
      if (out.length > 0 && (inFence || out.at(-1) !== "")) out.push("");
    } else {
      out.push(line);
      if (line.startsWith("```")) inFence = inFence ? line !== "```" : true;
    }
  }
  while (out.at(-1) === "") out.pop();
  return out;
}

describe("formatQuoteBlock", () => {
  it("quotes every line and keeps the passage's own lines", () => {
    fc.assert(
      fc.property(markdown, (source) => {
        const quote = formatQuoteBlock(source);
        for (const line of quote ? quote.split("\n") : []) {
          expect(line === ">" || line.startsWith("> ")).toBe(true);
        }
        expect(unquote(quote)).toEqual(expectedQuoteLines(source));
      }),
    );
  });

  it("keeps a code fence and every blank line inside it in one quote", () => {
    expect(formatQuoteBlock("Use this:\n\n\n```ts\nconst a = 1;\n\n\nconst b = 2;\n```\n\n\n")).toBe(
      [
        "> Use this:",
        ">",
        "> ```ts",
        "> const a = 1;",
        ">",
        ">",
        "> const b = 2;",
        "> ```",
      ].join("\n"),
    );
  });
});

describe("appendQuoteToDraft", () => {
  it("keeps the draft as written and adds the quote below one blank line", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), markdown, (draft, source) => {
        const quote = formatQuoteBlock(source);
        fc.pre(quote !== "");
        const next = appendQuoteToDraft(draft, quote);
        const kept = draft.replace(/\s+$/u, "");
        expect(next.endsWith(quote)).toBe(true);
        if (kept) {
          expect(next).toBe(`${kept}\n\n${quote}`);
          expect(next.startsWith(kept)).toBe(true);
        } else {
          expect(next).toBe(quote);
        }
      }),
    );
  });
});

const PANE: QuoteBox = { top: 100, bottom: 700, left: 40, right: 640 };
const SIZE = { width: 84, height: 32 };

// Lines of one selection, top to bottom, in viewport pixels. Some sit above
// or below the visible pane, as when the selection was scrolled partly away.
const selectionLines = fc
  .record({
    top: fc.integer({ min: -200, max: 900 }),
    count: fc.integer({ min: 1, max: 6 }),
    height: fc.integer({ min: 14, max: 24 }),
    left: fc.integer({ min: PANE.left - 20, max: PANE.right }),
    width: fc.integer({ min: 1, max: 600 }),
  })
  .map(({ top, count, height, left, width }) =>
    Array.from({ length: count }, (_, index): QuoteBox => ({
      top: top + index * height,
      bottom: top + (index + 1) * height,
      left: index === 0 ? left : PANE.left,
      right: index === 0 ? left + width : PANE.left + width,
    })),
  );

function overlaps(a: QuoteBox, b: QuoteBox): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

describe("placeQuotePopover", () => {
  it("stays inside the visible pane, beside the selection, above it when there is room", () => {
    fc.assert(
      fc.property(selectionLines, (lines) => {
        const placement = placeQuotePopover({ lines, bounds: PANE, size: SIZE });
        const visible = lines.filter((line) => line.bottom > PANE.top && line.top < PANE.bottom);
        if (visible.length === 0) {
          expect(placement).toBeUndefined();
          return;
        }
        expect(placement).toBeDefined();
        if (!placement) return;
        const box: QuoteBox = {
          top: placement.top,
          bottom: placement.top + SIZE.height,
          left: placement.left,
          right: placement.left + SIZE.width,
        };
        expect(box.left).toBeGreaterThanOrEqual(PANE.left + QUOTE_POPOVER_GAP);
        expect(box.right).toBeLessThanOrEqual(PANE.right - QUOTE_POPOVER_GAP);
        expect(box.top).toBeGreaterThanOrEqual(PANE.top);
        expect(box.bottom).toBeLessThanOrEqual(PANE.bottom);

        const first = visible[0];
        const last = visible.at(-1)!;
        const roomAbove = first.top - QUOTE_POPOVER_GAP - SIZE.height >= PANE.top + QUOTE_POPOVER_GAP / 2;
        expect(placement.side).toBe(roomAbove ? "above" : "below");
        const roomBelow = last.bottom + QUOTE_POPOVER_GAP + SIZE.height <= PANE.bottom - QUOTE_POPOVER_GAP / 2;
        // Wherever it fits, it covers none of the selected text.
        if (roomAbove || roomBelow) {
          for (const line of visible) expect(overlaps(box, line)).toBe(false);
        }
      }),
    );
  });

  it("sits under the last line when a sticky header leaves no room above", () => {
    const lines = [{ top: 130, bottom: 150, left: 100, right: 300 }, { top: 150, bottom: 170, left: 40, right: 200 }];
    expect(placeQuotePopover({ lines, bounds: { ...PANE, top: 128 }, size: SIZE })).toEqual({
      side: "below",
      top: 178,
      left: 78,
    });
  });

  it("keeps 8px inside the pane at the right edge", () => {
    const lines = [{ top: 400, bottom: 420, left: 600, right: 640 }];
    expect(placeQuotePopover({ lines, bounds: PANE, size: SIZE })).toEqual({
      side: "above",
      top: 360,
      left: PANE.right - QUOTE_POPOVER_GAP - SIZE.width,
    });
  });
});
