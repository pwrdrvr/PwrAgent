import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  clusterBoundaries,
  hasLoneSurrogate,
} from "../../../../../../../../packages/shared/src/__tests__/display-text-arbitraries";
import {
  ansiStyleToCss,
  buildAnsiOutputPreview,
  countRawOutputLines,
  parseAnsiLines,
  stripAnsiAndSanitizeOutput,
} from "../ansi-output";

const safeTextChunk = fc.stringMatching(/^[a-zA-Z0-9 _.:/()+-]{0,20}$/);
const sgrCodeArb = fc.constantFrom(
  "",
  "0",
  "1",
  "2",
  "3",
  "4",
  "31",
  "32",
  "33",
  "34",
  "36",
  "39",
  "1;32",
  "90",
  "38;5;208",
  "38;2;120;180;240",
);

describe("ansi-output", () => {
  it("parses standard SGR colors into theme CSS tokens without leaking escape bytes or U+FFFD", () => {
    const raw = "\u001b[1;32mPASS\u001b[0m \u001b[90msrc/app.test.ts\u001b[0m";
    const lines = parseAnsiLines(raw);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual([
      {
        text: "PASS",
        style: { bold: true, color: "var(--terminal-ansi-green)" },
      },
      { text: " " },
      {
        text: "src/app.test.ts",
        style: { color: "var(--terminal-ansi-bright-black)" },
      },
    ]);
    expect(stripAnsiAndSanitizeOutput(raw)).toBe("PASS src/app.test.ts");
    expect(ansiStyleToCss(lines[0]![0]!.style)).toEqual({
      color: "var(--terminal-ansi-green)",
      fontWeight: 600,
    });
  });

  it("strips non-SGR CSI/OSC/charset sequences cleanly while preserving U+FFFD for disallowed controls", () => {
    // Pinned counterexamples: tput sgr0 ESC(B, CSI with > private prefix, colon SGR subparams.
    expect(stripAnsiAndSanitizeOutput("\u001b[32mOK\u001b(B\u001b[m")).toBe("OK");
    expect(stripAnsiAndSanitizeOutput("\u001b[>4;2mhello\u001b[>4;0m")).toBe("hello");
    expect(stripAnsiAndSanitizeOutput("\u001b[4:3munderline\u001b[4:0m")).toBe("underline");

    const raw = "\u001b[2K\u001b]0;vitest\u0007hello\u0000world\u007f";
    expect(stripAnsiAndSanitizeOutput(raw)).toBe("hello\uFFFDworld\uFFFD");
    const lines = parseAnsiLines(raw);
    expect(lines.map((line) => line.map((segment) => segment.text).join("")).join("\n"))
      .toBe("hello\uFFFDworld\uFFFD");
  });

  it("ignores trailing ANSI resets after the final newline when counting lines", () => {
    // Shrunk MBT counterexample: trailing SGR after final \n must not count as an extra line.
    expect(countRawOutputLines("\n\u001b[38;5;208m")).toBe(1);
    expect(countRawOutputLines("line 1\nline 2\n\u001b[0m")).toBe(2);
    expect(countRawOutputLines("line 1\nline 2\n")).toBe(2);
    expect(countRawOutputLines("\u001b[0m")).toBe(0);
  });

  it("bounds collapsed preview parsing to maxLines regardless of total output length", () => {
    const huge =
      Array.from(
        { length: 8_000 },
        (_, index) => `\u001b[32mPASS\u001b[0m pkg-${index}.test.ts`,
      ).join("\n") + "\n";

    const preview = buildAnsiOutputPreview(huge, {
      isExpanded: false,
      previewLineLimit: 16,
      minOmittedLines: 4,
      previewCharLimit: 3_000,
    });

    expect(preview.isTruncated).toBe(true);
    expect(preview.totalLineCount).toBe(8_000);
    expect(preview.lines).toHaveLength(16);
    expect(preview.summary).toBe("Show 7,984 more lines");
    expect(preview.omittedNote).toBe("... 7,984 lines omitted");
  });

  it("always matches plain stripped text and bounded slices across arbitrary escapes and newlines", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            sgr: fc.option(sgrCodeArb, { nil: undefined }),
            extraEscape: fc.option(
              fc.constantFrom("\u001b(B", "\u001b[>4;2m", "\u001b[4:3m", "\u001b[2K"),
              { nil: undefined },
            ),
            text: safeTextChunk,
            newline: fc.constantFrom("", "\n", "\r\n"),
          }),
          { minLength: 1, maxLength: 16 },
        ),
        fc.integer({ min: 1, max: 8 }),
        (parts, maxLines) => {
          const raw = parts
            .map((part) =>
              `${part.sgr !== undefined ? `\u001b[${part.sgr}m` : ""}${part.extraEscape ?? ""}${part.text}${part.newline}`,
            )
            .join("");
          const expectedPlain = parts
            .map((part) => `${part.text}${part.newline ? "\n" : ""}`)
            .join("");

          const stripped = stripAnsiAndSanitizeOutput(raw);
          expect(stripped).toBe(expectedPlain);
          expect(stripped).not.toContain("\uFFFD");
          expect(stripped).not.toContain("\u001b");

          const fullLines = parseAnsiLines(raw);
          const rejoined = fullLines
            .map((line) => line.map((segment) => segment.text).join(""))
            .join("\n");
          expect(rejoined).toBe(expectedPlain);

          // Bounded parse must equal the exact prefix of the full parse.
          const bounded = parseAnsiLines(raw, { maxLines });
          expect(bounded).toEqual(fullLines.slice(0, maxLines));

          if (expectedPlain.length > 0) {
            const expectedLineCount = Math.max(
              expectedPlain.endsWith("\n")
                ? expectedPlain.split("\n").length - 1
                : expectedPlain.split("\n").length,
              1,
            );
            expect(countRawOutputLines(raw)).toBe(expectedLineCount);
          } else {
            expect(countRawOutputLines(raw)).toBe(0);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("handles OSC newlines, 8-bit C1 CSI/controls, surrogate boundaries, and combined line+char caps", () => {
    // Shrunk MBT counterexample: OSC containing a newline is escape-only -> 0 lines.
    expect(countRawOutputLines("\u001b]0;title\nline2\u0007")).toBe(0);
    expect(
      buildAnsiOutputPreview("\u001b]0;title\nline2\u0007", {
        isExpanded: false,
        previewLineLimit: 16,
        minOmittedLines: 4,
        previewCharLimit: 3_000,
      }),
    ).toEqual({
      isTruncated: false,
      shownLineCount: 0,
      summary: "",
      totalLineCount: 0,
      lines: [],
    });

    // Shrunk MBT counterexample: 8-bit CSI (\u009b) and C1 control (\u0085).
    expect(stripAnsiAndSanitizeOutput("\u009b31mFAIL\u009b0m\u0085")).toBe("FAIL\uFFFD");
    expect(countRawOutputLines("\u009b31m\u009b0m")).toBe(0);

    // Shrunk MBT counterexample: surrogate pair straddling maxChars must not tear.
    const tornCandidate = "𠮷日本𠮷हिन्दी";
    const bounded = parseAnsiLines(tornCandidate, { maxChars: 5 })
      .map((line) => line.map((seg) => seg.text).join(""))
      .join("\n");
    expect(hasLoneSurrogate(bounded)).toBe(false);
    expect(bounded).toBe("𠮷日本");

    // Shrunk MBT counterexample: 20 lines x 400 chars must still respect previewCharLimit.
    const longMultiLine = Array.from({ length: 20 }, () => "x".repeat(400)).join("\n");
    const preview = buildAnsiOutputPreview(longMultiLine, {
      isExpanded: false,
      previewLineLimit: 16,
      minOmittedLines: 4,
      previewCharLimit: 3_000,
    });
    const renderedPlain = preview.lines
      .map((line) => line.map((seg) => seg.text).join(""))
      .join("\n");
    expect(preview.isTruncated).toBe(true);
    expect(preview.lines.length).toBeLessThanOrEqual(16);
    expect(renderedPlain.length).toBeLessThanOrEqual(3_000);
    expect(preview.summary).toBe("Show all 20 lines");
  });

  it("property: maxChars truncation never tears surrogate pairs or grapheme clusters", () => {
    const unit = fc.constantFrom(
      "a",
      "日本",
      "한",
      "e\u0301",
      "😀",
      "𠮷",
      "🇺🇸",
      "👍🏽",
      "👨\u200d👩\u200d👧\u200d👦",
      "हिन्दी",
      "العربية",
    );

    fc.assert(
      fc.property(
        fc.array(unit, { minLength: 10, maxLength: 30 }),
        fc.integer({ min: 4, max: 32 }),
        fc.boolean(),
        (pieces, maxChars, withAnsi) => {
          const raw = withAnsi
            ? pieces.map((piece, i) => (i % 3 === 0 ? `\u001b[32m${piece}\u001b[0m` : piece)).join("")
            : pieces.join("");
          const plain = stripAnsiAndSanitizeOutput(raw);
          const lines = parseAnsiLines(raw, { maxChars });
          const rendered = lines.map((line) => line.map((seg) => seg.text).join("")).join("\n");

          expect(hasLoneSurrogate(rendered)).toBe(false);
          expect(rendered.length).toBeLessThanOrEqual(maxChars);
          expect(plain.startsWith(rendered)).toBe(true);
          expect(clusterBoundaries(plain).has(rendered.length)).toBe(true);
        },
      ),
      { numRuns: 80 },
    );
  });

  it("property: countRawOutputLines matches stripAnsiAndSanitizeOutput across OSC newlines and C1 controls", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.constantFrom(
            "hello",
            "日本語",
            "\n",
            "\r\n",
            "\u001b[31m",
            "\u001b[0m",
            "\u001b]0;title\nline2\u0007",
            "\u001b]8;;https://example.com\u001b\\",
            "\u009b31m",
            "\u0085",
          ),
          { minLength: 1, maxLength: 12 },
        ),
        (parts) => {
          const raw = parts.join("");
          const plain = stripAnsiAndSanitizeOutput(raw);
          // eslint-disable-next-line no-control-regex
          expect(plain).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);

          const expectedLines =
            plain.length === 0
              ? 0
              : plain.endsWith("\n")
                ? plain.split("\n").length - 1
                : plain.split("\n").length;
          expect(countRawOutputLines(raw)).toBe(expectedLines);
        },
      ),
      { numRuns: 80 },
    );
  });

  it("does not emit a phantom blank line or undercount remaining lines when maxChars cuts at a line start", () => {
    for (const raw of [
      "abcd\nefgh\nijkl\nmnop",
      "\u001b[32mabcd\u001b[0m\n\u001b[31mefgh\u001b[0m\nijkl\nmnop",
    ]) {
      // Exact line-boundary exhaustion (`4 + 1 === 5`): line 2 cannot fit any char.
      const exactBoundary = buildAnsiOutputPreview(raw, {
        isExpanded: false,
        previewLineLimit: 2,
        minOmittedLines: 2,
        previewCharLimit: 5,
      });
      expect(exactBoundary.isTruncated).toBe(true);
      expect(exactBoundary.lines).toHaveLength(1);
      expect(exactBoundary.lines[0]?.map((s) => s.text).join("")).toBe("abcd");
      expect(exactBoundary.omittedNote).toContain("3 more lines");
    }

    for (const raw of [
      "abcd\n𠮷efgh\nijkl\nmnop",
      "\u001b[32mabcd\u001b[0m\n\u001b[31m𠮷efgh\u001b[0m\nijkl\nmnop",
    ]) {
      // Remaining budget is 1 UTF-16 code unit before a 2-code-unit surrogate pair.
      const subGrapheme = buildAnsiOutputPreview(raw, {
        isExpanded: false,
        previewLineLimit: 2,
        minOmittedLines: 2,
        previewCharLimit: 6,
      });
      expect(subGrapheme.isTruncated).toBe(true);
      expect(subGrapheme.lines).toHaveLength(1);
      expect(subGrapheme.lines[0]?.map((s) => s.text).join("")).toBe("abcd");
      expect(subGrapheme.omittedNote).toContain("3 more lines");

      // Non-line-limited char truncation also rolls back the opening newline.
      const charOnly = buildAnsiOutputPreview("abcd\n𠮷efgh", {
        isExpanded: false,
        previewLineLimit: 16,
        minOmittedLines: 4,
        previewCharLimit: 6,
      });
      expect(charOnly.isTruncated).toBe(true);
      expect(charOnly.lines).toHaveLength(1);
      expect(charOnly.omittedNote).toBe("... 7 characters omitted");
    }

    // Property: truncating non-empty multi-line outputs under maxChars never ends in a phantom empty line.
    const nonEmptyLine = fc.constantFrom("abcd", "𠮷xy", "日本語", "e\u0301z", "hello");
    fc.assert(
      fc.property(
        fc.array(nonEmptyLine, { minLength: 2, maxLength: 6 }),
        fc.integer({ min: 4, max: 20 }),
        fc.boolean(),
        (linesInput, maxChars, withAnsi) => {
          const raw = withAnsi
            ? linesInput.map((line) => `\u001b[32m${line}\u001b[0m`).join("\n")
            : linesInput.join("\n");
          const parsed = parseAnsiLines(raw, { maxChars });
          expect(parsed.length).toBeGreaterThanOrEqual(1);
          if (parsed.length > 1) {
            const lastText = parsed[parsed.length - 1]!.map((seg) => seg.text).join("");
            expect(lastText.length).toBeGreaterThan(0);
          }
        },
      ),
      { numRuns: 80 },
    );
  });
});
