import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ansiStyleToCss,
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

  it("strips non-SGR CSI/OSC control sequences cleanly while preserving U+FFFD for disallowed controls", () => {
    const raw = "\u001b[2K\u001b]0;vitest\u0007hello\u0000world\u007f";
    expect(stripAnsiAndSanitizeOutput(raw)).toBe("hello\uFFFDworld\uFFFD");
    const lines = parseAnsiLines(raw);
    expect(lines.map((line) => line.map((segment) => segment.text).join("")).join("\n"))
      .toBe("hello\uFFFDworld\uFFFD");
  });

  it("always matches plain stripped text across arbitrary SGR sequences and newlines", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            sgr: fc.option(sgrCodeArb, { nil: undefined }),
            text: safeTextChunk,
            newline: fc.boolean(),
          }),
          { minLength: 1, maxLength: 16 },
        ),
        (parts) => {
          const raw = parts
            .map((part) => `${part.sgr !== undefined ? `\u001b[${part.sgr}m` : ""}${part.text}${part.newline ? "\n" : ""}`)
            .join("");
          const expectedPlain = parts
            .map((part) => `${part.text}${part.newline ? "\n" : ""}`)
            .join("");

          const stripped = stripAnsiAndSanitizeOutput(raw);
          expect(stripped).toBe(expectedPlain);
          expect(stripped).not.toContain("\uFFFD");
          expect(stripped).not.toContain("\u001b");

          const parsedLines = parseAnsiLines(raw);
          const rejoined = parsedLines
            .map((line) => line.map((segment) => segment.text).join(""))
            .join("\n");
          expect(rejoined).toBe(expectedPlain);
        },
      ),
      { numRuns: 100 },
    );
  });
});
