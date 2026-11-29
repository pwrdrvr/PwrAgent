import fc from "fast-check";
import { describe, expect, it } from "vitest";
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
});
