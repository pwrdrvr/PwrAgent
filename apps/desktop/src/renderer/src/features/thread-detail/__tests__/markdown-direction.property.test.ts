import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MAX_DIRECTION_SCAN_NODES,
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
  "؟", // Arabic question mark (AL)
  "؛", // Arabic semicolon (AL)
  "־", // Hebrew maqaf (R)
  "׳", // Hebrew geresh (R)
  "״", // Hebrew gershayim (R)
  "׃", // Hebrew sof pasuq (R)
  "؋", // Afghani sign (AL)
  "٭", // Arabic five-pointed star (AL)
  "۔", // Arabic full stop (AL)
  "\u07c0", // NKo digit zero (R)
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
  "Ⅳ", // Roman numeral four (Nl, strong L)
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
    expect(
      hasBlockDirectionChild({
        type: "element",
        tagName: "li",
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
          { type: "text", value: "\nمرحبا بالعالم" },
        ],
      }),
    ).toBe(true);
  });

  it("skips local skill and directory chip anchors while keeping normal external and file links directional", () => {
    const chipAnchorArb = fc.constantFrom(
      { href: "/Users/example/.agents/skills/release/SKILL.md", text: "$release" },
      { href: "file:///Users/example/.agents/skills/release/SKILL.md", text: "Open Release Skill" },
      { href: "/Users/example/custom-skill.md", text: "$custom" },
      { href: "~/pwrdrvr/PwrAgnt", text: "@PwrAgnt" },
      { href: "/Users/example/pwrdrvr/PwrAgnt", text: "@PwrAgnt" },
      { href: "C:%5Cwork%5CPwrAgnt", text: "@PwrAgnt" },
    );
    fc.assert(
      fc.property(
        chipAnchorArb,
        neutralPrefixArb,
        rtlCharArb,
        (chip, prefix, rtlChar) => {
          const blockquote = {
            type: "element",
            tagName: "blockquote",
            children: [
              {
                type: "element",
                tagName: "p",
                children: [
                  {
                    type: "element",
                    tagName: "a",
                    properties: { href: chip.href },
                    children: [{ type: "text", value: chip.text }],
                  },
                  { type: "text", value: ` ${prefix}${rtlChar}` },
                ],
              },
            ],
          };
          expect(resolveMarkdownContainerDirection(blockquote, null)).toBe("rtl");
        },
      ),
    );

    // Non-chip external and regular local file links remain directional.
    for (const nonChip of [
      { href: "https://github.com/pwrdrvr/PwrAgent", text: "@pwrdrvr" },
      { href: "/Users/example/src/main.ts", text: "main.ts" },
    ]) {
      const blockquote = {
        type: "element",
        tagName: "blockquote",
        children: [
          {
            type: "element",
            tagName: "p",
            children: [
              {
                type: "element",
                tagName: "a",
                properties: { href: nonChip.href },
                children: [{ type: "text", value: nonChip.text }],
              },
              { type: "text", value: " مرحبا" },
            ],
          },
        ],
      };
      expect(resolveMarkdownContainerDirection(blockquote, null)).toBe("ltr");
    }
  });

  it("matches Chromium UAX #9 strong RTL punctuation/digits and LTR Roman numerals", () => {
    for (const rtlStrong of ["؟", "؛", "־", "׳", "״", "׃", "؋", "٭", "۔", "\u07c0"]) {
      expect(inferFirstStrongDirection(`${rtlStrong} English`)).toBe("rtl");
    }
    expect(inferFirstStrongDirection("Ⅳ مرحبا")).toBe("ltr");
  });

  it("keeps skipped explicit-dir children isolated from root cache lookups", () => {
    const innerRtl = {
      type: "element",
      tagName: "blockquote",
      properties: { dir: "auto" },
      children: [{ type: "text", value: "اقتباس داخلي" }],
    };
    const outerLtr = {
      type: "element",
      tagName: "blockquote",
      children: [innerRtl, { type: "text", value: "Outer English" }],
    };
    // Visiting innerRtl as a skipped child of outerLtr must not poison innerRtl's own root lookup.
    expect(resolveMarkdownContainerDirection(outerLtr, null)).toBe("ltr");
    expect(resolveMarkdownContainerDirection(innerRtl, null)).toBe("rtl");
  });

  it("bounds streaming neutral table scans to O(1) per chunk and memoizes nested containers", () => {
    const measureStreamingTableVisits = (rows: number): number => {
      let cellVisits = 0;
      for (let currentRows = 1; currentRows <= rows; currentRows += 1) {
        const tbody = {
          type: "element",
          tagName: "tbody",
          children: Array.from({ length: currentRows }, (_, rowIndex) => ({
            type: "element",
            tagName: "tr",
            children: Array.from({ length: 5 }, (_, colIndex) => ({
              type: "element",
              tagName: "td",
              get children() {
                cellVisits += 1;
                return [{ type: "text", value: `${rowIndex}.${colIndex}` }];
              },
            })),
          })),
        };
        const table = { type: "element", tagName: "table", children: [tbody] };
        expect(resolveMarkdownContainerDirection(table, null)).toBe("auto");
      }
      return cellVisits;
    };

    const visits50 = measureStreamingTableVisits(50);
    const visits200 = measureStreamingTableVisits(200);
    // Unbounded streaming rescans scale 16x from 50 to 200 rows; bounded scans stay strictly linear (~4x).
    expect(visits200 / visits50).toBeLessThan(5);
    expect(visits200).toBeLessThan(200 * MAX_DIRECTION_SCAN_NODES);

    // Nested neutral containers reuse cached child directions rather than re-walking O(depth * N).
    let leafReads = 0;
    const innerList = {
      type: "element",
      tagName: "ul",
      children: Array.from({ length: 8 }, (_, index) => ({
        type: "element",
        tagName: "li",
        get children() {
          leafReads += 1;
          return [{ type: "text", value: `${index}` }];
        },
      })),
    };
    const chain: Array<{ type: string; tagName: string; children: unknown[] }> = [innerList];
    for (let depth = 1; depth < 12; depth += 1) {
      chain.push({ type: "element", tagName: "blockquote", children: [chain[chain.length - 1]] });
    }
    for (let index = chain.length - 1; index >= 0; index -= 1) {
      expect(resolveMarkdownContainerDirection(chain[index], null)).toBe("auto");
    }
    // Each leaf's `children` getter is read at most twice (Array.isArray + iteration) on its single walk.
    expect(leafReads).toBeLessThanOrEqual(8 * 2);

    // Pathological skipped sibling runs are also capped by MAX_DIRECTION_SCAN_NODES.
    let skippedReads = 0;
    const manySkippedSiblings = {
      type: "element",
      tagName: "blockquote",
      children: Array.from({ length: 400 }, () => ({
        type: "element",
        get tagName() {
          skippedReads += 1;
          return "code";
        },
        children: [{ type: "text", value: "const x = 1;" }],
      })),
    };
    expect(resolveMarkdownContainerDirection(manySkippedSiblings, null)).toBe("auto");
    expect(skippedReads).toBeLessThanOrEqual(MAX_DIRECTION_SCAN_NODES);
  });
});
