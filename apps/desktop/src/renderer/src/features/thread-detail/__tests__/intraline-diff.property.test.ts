import fc from "fast-check";
import { describe, expect, it } from "vitest";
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
      fc.constantFrom("😀", "🚀", "🧪", "é", "中"),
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

  it("never splits surrogate pairs and always preserves exact text", () => {
    // Regression: emoji differing only in low surrogate or length boundary must stay intact.
    const emojiPair = computeIntralineSpans("status: 😀 ok", "status: 😁 ok");
    expect(emojiPair).toBeDefined();
    for (const span of [...emojiPair!.removed, ...emojiPair!.added]) {
      expect(hasLoneSurrogate(span.text)).toBe(false);
    }

    fc.assert(
      fc.property(VALID_TEXT_ARB, VALID_TEXT_ARB, (removed, added) => {
        const result = computeIntralineSpans(removed, added);
        if (!result) {
          return;
        }
        expect(result.removed.map((span) => span.text).join("")).toBe(removed);
        expect(result.added.map((span) => span.text).join("")).toBe(added);
        for (const span of [...result.removed, ...result.added]) {
          expect(hasLoneSurrogate(span.text)).toBe(false);
        }
      }),
      { numRuns: 100 },
    );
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
});
