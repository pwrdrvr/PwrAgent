import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { splitGraphemes } from "@pwragent/shared/text-graphemes";
import { hasLoneSurrogate } from "../../../../../../../../packages/shared/src/__tests__/display-text-arbitraries";
import type { DiffRow } from "../../../../../shared/unified-diff";
import {
  buildSplitDiffRows,
  computeDiffIntralineMap,
  computeIntralineSpans,
  mergeSyntaxAndIntraline,
} from "../intraline-diff";
import type { SyntaxToken } from "../syntax-highlight";

const VALID_TEXT_ARB = fc
  .array(
    fc.oneof(
      fc.constantFrom("a", "b", " ", "_", ".", "/", ":", "(", ")", "x", "1", "2"),
      fc.constantFrom(
        "😀",
        "😁",
        "🚀",
        "🇺🇸",
        "🇺🇳",
        "👨‍👩‍👧",
        "👨‍👩‍👦",
        "e\u0301",
        "e\u0302",
        "مَ",
        "مُ",
        "رْ",
        "שָׁ",
        "שֶׁ",
        "中",
        "日",
        "한",
        "葛\u{E0100}",
        "葛\u{E0101}",
      ),
    ),
    { minLength: 0, maxLength: 30 },
  )
  .map((parts) => parts.join(""));

describe("intraline-diff", () => {
  it("highlights the changed middle substring on paired code edits", () => {
    const result = computeIntralineSpans(
      "import { beta } from './beta';",
      "import { beta } from './beta/index';",
    );
    expect(result).toBeDefined();
    expect(result!.removed.map((span) => span.text).join("")).toBe(
      "import { beta } from './beta';",
    );
    expect(result!.added.map((span) => span.text).join("")).toBe(
      "import { beta } from './beta/index';",
    );
    expect(result!.added.filter((span) => span.changed).map((span) => span.text)).toEqual([
      "/index",
    ]);
  });

  it("never splits surrogate pairs or grapheme clusters (Arabic, Hebrew, CJK IVS, ZWJ, flags, NFD) and always preserves exact text", () => {
    // Regression examples: every counterexample must preserve whole grapheme clusters
    // so Arabic harakat, Hebrew niqqud, CJK variation selectors, flags, and ZWJ emoji
    // are never torn across <mark> boundaries.
    const counterexamples: Array<[string, string]> = [
      ["status: 😀 ok", "status: 😁 ok"],
      ["قراءة مَرْحَبًا هنا", "قراءة مُرْحَبًا هنا"],
      ["ברכה שָׁלוֹם כאן", "ברכה שֶׁלוֹם כאן"],
      ["地名 葛\u{E0100} 市", "地名 葛\u{E0101} 市"],
      ["flag: 🇺🇸!", "flag: 🇺🇳!"],
      ["team: 👨‍👩‍👧 ok", "team: 👨‍👩‍👦 ok"],
      ["cafe\u0301 test", "cafe\u0300 test"],
    ];

    for (const [removed, added] of counterexamples) {
      const pair = computeIntralineSpans(removed, added);
      expect(pair).toBeDefined();
      expect(pair!.removed.flatMap((span) => splitGraphemes(span.text))).toEqual(
        splitGraphemes(removed),
      );
      expect(pair!.added.flatMap((span) => splitGraphemes(span.text))).toEqual(
        splitGraphemes(added),
      );
      for (const span of [...pair!.removed, ...pair!.added]) {
        expect(hasLoneSurrogate(span.text)).toBe(false);
      }
    }

    fc.assert(
      fc.property(VALID_TEXT_ARB, VALID_TEXT_ARB, (removed, added) => {
        const result = computeIntralineSpans(removed, added);
        if (!result) {
          return;
        }
        expect(result.removed.map((span) => span.text).join("")).toBe(removed);
        expect(result.added.map((span) => span.text).join("")).toBe(added);
        expect(result.removed.flatMap((span) => splitGraphemes(span.text))).toEqual(
          splitGraphemes(removed),
        );
        expect(result.added.flatMap((span) => splitGraphemes(span.text))).toEqual(
          splitGraphemes(added),
        );
        for (const span of [...result.removed, ...result.added]) {
          expect(hasLoneSurrogate(span.text)).toBe(false);
        }
      }),
      { numRuns: 100 },
    );
  });

  it("never truncates or corrupts fallbackText when syntax tokens or intraline spans disagree in length or content", () => {
    const truncatedSyntax = mergeSyntaxAndIntraline(
      [{ content: "foo", color: "var(--syntax-token-keyword)" }],
      [
        { text: "foo", changed: false },
        { text: "bar", changed: true },
      ],
      "foobar",
    );
    expect(truncatedSyntax.map((token) => token.content).join("")).toBe("foobar");
    expect(truncatedSyntax.some((token) => token.changed && token.content === "bar")).toBe(true);

    const mismatchedSyntax = mergeSyntaxAndIntraline(
      [{ content: "wrong!", color: "var(--syntax-token-string)" }],
      [
        { text: "foo", changed: false },
        { text: "bar", changed: true },
      ],
      "foobar",
    );
    expect(mismatchedSyntax.map((token) => token.content).join("")).toBe("foobar");

    const mismatchedIntraline = mergeSyntaxAndIntraline(
      [{ content: "foobar", color: "var(--syntax-token-keyword)" }],
      [{ text: "foo", changed: false }],
      "foobar",
    );
    expect(mismatchedIntraline.map((token) => token.content).join("")).toBe("foobar");
    expect(mismatchedIntraline[0]?.color).toBe("var(--syntax-token-keyword)");
  });

  it("merges syntax tokens and intraline spans while preserving text, colors, and changed bits", () => {
    const tokenSliceArb = fc.array(
      fc.record({
        content: fc.stringMatching(/^[a-z0-9 _]{1,6}$/),
        color: fc.option(
          fc.constantFrom("var(--syntax-token-keyword)", "var(--syntax-token-string)"),
          { nil: undefined },
        ),
        italic: fc.option(fc.constant(true), { nil: undefined }),
      }),
      { minLength: 1, maxLength: 8 },
    );

    fc.assert(
      fc.property(
        tokenSliceArb,
        fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }),
        (tokens, changedFlags) => {
          const fullText = tokens.map((token) => token.content).join("");
          const spans = [];
          let offset = 0;
          const chunkSize = Math.max(1, Math.floor(fullText.length / changedFlags.length));
          for (let index = 0; index < changedFlags.length && offset < fullText.length; index += 1) {
            const end = index === changedFlags.length - 1
              ? fullText.length
              : Math.min(fullText.length, offset + chunkSize);
            spans.push({
              text: fullText.slice(offset, end),
              changed: changedFlags[index]!,
            });
            offset = end;
          }

          const syntaxTokens: SyntaxToken[] = tokens.map((token) => ({
            content: token.content,
            ...(token.color ? { color: token.color } : {}),
            ...(token.italic ? { italic: true } : {}),
          }));
          const merged = mergeSyntaxAndIntraline(syntaxTokens, spans, fullText);
          expect(merged.map((token) => token.content).join("")).toBe(fullText);

          // Every character position keeps both its original syntax color and changed flag.
          const expectedColors: Array<string | undefined> = [];
          for (const token of syntaxTokens) {
            for (let i = 0; i < token.content.length; i += 1) {
              expectedColors.push(token.color);
            }
          }
          const expectedChanged: boolean[] = [];
          for (const span of spans) {
            for (let i = 0; i < span.text.length; i += 1) {
              expectedChanged.push(span.changed);
            }
          }

          let cursor = 0;
          for (const token of merged) {
            for (let i = 0; i < token.content.length; i += 1) {
              expect(token.color).toBe(expectedColors[cursor]);
              expect(Boolean(token.changed)).toBe(expectedChanged[cursor]);
              cursor += 1;
            }
          }
          expect(cursor).toBe(fullText.length);
        },
      ),
      { numRuns: 80 },
    );
  });

  it("builds split diff rows preserving exact hunk, old-side, and new-side sequences", () => {
    const rowKindArb = fc.constantFrom<DiffRow["kind"]>(
      "hunk",
      "context",
      "removed",
      "added",
    );

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            kind: rowKindArb,
            text: fc.stringMatching(/^[a-z0-9 _]{1,16}$/),
          }),
          { minLength: 1, maxLength: 24 },
        ),
        (rawRows) => {
          let oldLine = 1;
          let newLine = 1;
          const rows: DiffRow[] = rawRows.map((entry) => {
            if (entry.kind === "hunk") {
              return { kind: "hunk", text: `@@ -${oldLine},1 +${newLine},1 @@` };
            }
            if (entry.kind === "context") {
              return { kind: "context", oldNumber: oldLine++, newNumber: newLine++, text: entry.text };
            }
            if (entry.kind === "removed") {
              return { kind: "removed", oldNumber: oldLine++, text: entry.text };
            }
            return { kind: "added", newNumber: newLine++, text: entry.text };
          });

          const intralineMap = computeDiffIntralineMap(rows);
          const split = buildSplitDiffRows(rows, intralineMap);

          const expectedHunks = rows.filter((row) => row.kind === "hunk").map((row) => row.text);
          const actualHunks = split
            .filter((row): row is { kind: "hunk"; text: string } => row.kind === "hunk")
            .map((row) => row.text);
          expect(actualHunks).toEqual(expectedHunks);

          const expectedOld = rows
            .filter((row) => row.kind === "context" || row.kind === "removed")
            .map((row) => ({ kind: row.kind, lineNumber: row.oldNumber, text: row.text }));
          const actualOld = split
            .filter((row) => row.kind === "pair" && row.left.kind !== "empty")
            .map((row) => {
              if (row.kind !== "pair") {
                throw new Error("unreachable");
              }
              return {
                kind: row.left.kind,
                lineNumber: row.left.lineNumber,
                text: row.left.text,
              };
            });
          expect(actualOld).toEqual(expectedOld);

          const expectedNew = rows
            .filter((row) => row.kind === "context" || row.kind === "added")
            .map((row) => ({ kind: row.kind, lineNumber: row.newNumber, text: row.text }));
          const actualNew = split
            .filter((row) => row.kind === "pair" && row.right.kind !== "empty")
            .map((row) => {
              if (row.kind !== "pair") {
                throw new Error("unreachable");
              }
              return {
                kind: row.right.kind,
                lineNumber: row.right.lineNumber,
                text: row.right.text,
              };
            });
          expect(actualNew).toEqual(expectedNew);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("scales linearly in deterministic work across 200, 400, and 800 interleaved and contiguous rows", () => {
    const buildInterleavedRows = (pairCount: number): DiffRow[] => {
      const rows: DiffRow[] = [{ kind: "hunk", text: `@@ -1,${pairCount} +1,${pairCount} @@` }];
      for (let index = 0; index < pairCount; index += 1) {
        rows.push({
          kind: "removed",
          oldNumber: index + 1,
          text: `const value_${String(index).padStart(4, "0")} = "قراءة مَرْحَبًا / old_${String(index).padStart(4, "0")}";`,
        });
        rows.push({
          kind: "added",
          newNumber: index + 1,
          text: `const value_${String(index).padStart(4, "0")} = "قراءة مُرْحَبًا / new_${String(index).padStart(4, "0")}";`,
        });
      }
      return rows;
    };

    const buildContiguousBlockRows = (pairCount: number): DiffRow[] => {
      const rows: DiffRow[] = [{ kind: "hunk", text: `@@ -1,${pairCount} +1,${pairCount} @@` }];
      for (let index = 0; index < pairCount; index += 1) {
        rows.push({
          kind: "removed",
          oldNumber: index + 1,
          text: `const block_${String(index).padStart(4, "0")} = "ברכה שָׁלוֹם / old_${String(index).padStart(4, "0")}";`,
        });
      }
      for (let index = 0; index < pairCount; index += 1) {
        rows.push({
          kind: "added",
          newNumber: index + 1,
          text: `const block_${String(index).padStart(4, "0")} = "ברכה שֶׁלוֹם / new_${String(index).padStart(4, "0")}";`,
        });
      }
      return rows;
    };

    const measureWork = (rows: readonly DiffRow[]) => {
      let segmentCalls = 0;
      let segmentedChars = 0;
      const originalSegment = Intl.Segmenter.prototype.segment;
      const spy = vi.spyOn(Intl.Segmenter.prototype, "segment").mockImplementation(function (
        this: Intl.Segmenter,
        input: string,
      ) {
        segmentCalls += 1;
        segmentedChars += input.length;
        return originalSegment.call(this, input);
      });
      try {
        const intralineMap = computeDiffIntralineMap(rows);
        const splitRows = buildSplitDiffRows(rows, intralineMap);
        return {
          segmentCalls,
          segmentedChars,
          intralineSize: intralineMap.size,
          splitRowCount: splitRows.length,
        };
      } finally {
        spy.mockRestore();
      }
    };

    for (const buildRows of [buildInterleavedRows, buildContiguousBlockRows]) {
      const m200 = measureWork(buildRows(200));
      const m400 = measureWork(buildRows(400));
      const m800 = measureWork(buildRows(800));

      expect(m200.intralineSize).toBe(400);
      expect(m400.intralineSize).toBe(800);
      expect(m800.intralineSize).toBe(1600);
      expect(m200.splitRowCount).toBe(201);
      expect(m400.splitRowCount).toBe(401);
      expect(m800.splitRowCount).toBe(801);

      // Exact O(N) work scaling: doubling N doubles grapheme segmentation calls
      // and scanned characters rather than growing quadratically (4x / 16x).
      expect(m200.segmentCalls).toBe(400);
      expect(m400.segmentCalls).toBe(m200.segmentCalls * 2);
      expect(m800.segmentCalls).toBe(m200.segmentCalls * 4);
      expect(m400.segmentedChars).toBe(m200.segmentedChars * 2);
      expect(m800.segmentedChars).toBe(m200.segmentedChars * 4);
    }
  });
});
