import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  hasBlockDirectionChild,
  inferFirstStrongDirection,
  resolveMarkdownContainerDirection,
} from "../markdown-direction";

const NEUTRAL_UNITS = [
  " ",
  "\t",
  "\n",
  "0",
  "9",
  "١",
  "٩",
  "۰",
  "۹",
  ".",
  ",",
  ":",
  ";",
  "!",
  "?",
  "(",
  ")",
  "[",
  "]",
  "#",
  "-",
  "*",
  "/",
  "✓",
  "→",
  "😎",
  "\u064e", // Arabic fatha (NSM)
  "\u0651", // Arabic shadda (NSM)
  "\u05b8", // Hebrew qamats (NSM)
] as const;

const RTL_LETTERS = [
  "ا",
  "ب",
  "م",
  "ش",
  "ي",
  "پ",
  "א",
  "ש",
  "ת",
  "ע",
  "ܒ",
  "ހ",
] as const;

const LTR_LETTERS = [
  "a",
  "Z",
  "é",
  "Ω",
  "Ж",
  "中",
  "日",
  "あ",
  "カ",
  "한",
  "अ",
  "ก",
] as const;

const neutralPrefixArb = fc.string({
  unit: fc.constantFrom(...NEUTRAL_UNITS),
  minLength: 0,
  maxLength: 16,
});

const rtlCharArb = fc.constantFrom(...RTL_LETTERS);
const ltrCharArb = fc.constantFrom(...LTR_LETTERS);
const trailingTextArb = fc.string({
  unit: fc.constantFrom(...NEUTRAL_UNITS, ...RTL_LETTERS, ...LTR_LETTERS),
  minLength: 0,
  maxLength: 24,
});

describe("markdown-direction properties", () => {
  it("resolves to rtl when the first strong character after any neutral/digit/diacritic prefix is RTL", () => {
    fc.assert(
      fc.property(
        neutralPrefixArb,
        rtlCharArb,
        trailingTextArb,
        (prefix, firstStrong, suffix) => {
          expect(inferFirstStrongDirection(`${prefix}${firstStrong}${suffix}`)).toBe("rtl");
        },
      ),
    );
  });

  it("resolves to ltr when the first strong character after any neutral/digit/diacritic prefix is LTR or CJK", () => {
    fc.assert(
      fc.property(
        neutralPrefixArb,
        ltrCharArb,
        trailingTextArb,
        (prefix, firstStrong, suffix) => {
          expect(inferFirstStrongDirection(`${prefix}${firstStrong}${suffix}`)).toBe("ltr");
        },
      ),
    );
  });

  it("returns undefined for strings composed solely of neutrals, digits, combining marks, and symbols", () => {
    fc.assert(
      fc.property(neutralPrefixArb, (neutralOnly) => {
        expect(inferFirstStrongDirection(neutralOnly)).toBeUndefined();
      }),
    );
  });

  it("honors explicit directional marks RLM, ALM, and LRM before opposite-script text", () => {
    fc.assert(
      fc.property(
        neutralPrefixArb,
        ltrCharArb,
        rtlCharArb,
        (prefix, ltr, rtl) => {
          expect(inferFirstStrongDirection(`${prefix}\u200f${ltr}`)).toBe("rtl");
          expect(inferFirstStrongDirection(`${prefix}\u061c${ltr}`)).toBe("rtl");
          expect(inferFirstStrongDirection(`${prefix}\u200e${rtl}`)).toBe("ltr");
        },
      ),
    );
  });

  it("skips code, pre, math, svg, and sr-only descendants when resolving container direction", () => {
    const skippedTagArb = fc.constantFrom("code", "pre", "svg", "math", "bdi");
    fc.assert(
      fc.property(
        skippedTagArb,
        fc.string({ unit: ltrCharArb, minLength: 1, maxLength: 12 }),
        neutralPrefixArb,
        rtlCharArb,
        (skippedTag, codeText, prefix, rtlChar) => {
          const hastNode = {
            type: "element",
            tagName: "blockquote",
            children: [
              {
                type: "element",
                tagName: "h2",
                properties: { className: ["sr-only"] },
                children: [{ type: "text", value: "Footnotes" }],
              },
              {
                type: "element",
                tagName: "p",
                children: [
                  {
                    type: "element",
                    tagName: skippedTag,
                    children: [{ type: "text", value: codeText }],
                  },
                  { type: "text", value: `${prefix}${rtlChar}` },
                ],
              },
            ],
          };
          expect(resolveMarkdownContainerDirection(hastNode, null)).toBe("rtl");
        },
      ),
    );

    const codeOnlyBlock = {
      type: "element",
      tagName: "blockquote",
      children: [
        {
          type: "element",
          tagName: "pre",
          children: [
            {
              type: "element",
              tagName: "code",
              children: [{ type: "text", value: "const x = 1;" }],
            },
          ],
        },
      ],
    };
    expect(resolveMarkdownContainerDirection(codeOnlyBlock, null)).toBe("auto");
  });

  it("distinguishes tight and loose list items via block-direction child detection", () => {
    expect(
      hasBlockDirectionChild({
        type: "element",
        tagName: "li",
        children: [{ type: "text", value: "عنصر بسيط" }],
      }),
    ).toBe(false);
    expect(
      hasBlockDirectionChild({
        type: "element",
        tagName: "li",
        children: [
          {
            type: "element",
            tagName: "p",
            children: [{ type: "text", value: "عنصر متعدد الفقرات" }],
          },
        ],
      }),
    ).toBe(true);
  });
});
