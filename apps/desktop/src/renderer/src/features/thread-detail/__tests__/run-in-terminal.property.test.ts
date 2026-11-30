import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  formatCommandForTerminalWrite,
  formatTerminalSnippetForComposer,
  sanitizeTerminalSnippetText,
  TERMINAL_COMPOSER_SNIPPET_MAX_CHARS,
} from "../run-in-terminal";

describe("run-in-terminal security & formatting properties", () => {
  const nastyPieceArb = fc.oneof(
    fc.string({ minLength: 0, maxLength: 16 }),
    fc.constantFrom(
      "\x1b[200~",
      "\x1b[201~",
      "\x1b[31merr\x1b[0m",
      "\x1b]0;title\x07",
      "\x1b]52;c;YmFk\x1b\\",
      "\x1bP1+r\x1b\\",
      "\x00\x03\x04\x07\x1b\x7f\x9b",
      "```",
      "``````",
      "🚀",
      "echo ok\n",
    ),
  );

  it("bracketed-paste formatting never allows untrusted command text to break out or inject ESC/C0/C1 controls", () => {
    fc.assert(
      fc.property(
        fc.array(nastyPieceArb, { minLength: 1, maxLength: 20, size: "max" }),
        (pieces) => {
          const input = pieces.join("");
          const written = formatCommandForTerminalWrite(input, { bracketedPaste: true });
          if (written === undefined) return;
          expect(written.startsWith("\x1b[200~")).toBe(true);
          expect(written.endsWith("\x1b[201~\r")).toBe(true);
          const inner = written.slice("\x1b[200~".length, -"\x1b[201~\r".length);
          expect(inner).not.toContain("\x1b");
          expect(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f-\x9f]/.test(inner)).toBe(false);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("composer snippet formatting always bounds output, strips controls, avoids split surrogates, and uses an unbreakable fence", () => {
    fc.assert(
      fc.property(
        fc.array(nastyPieceArb, { minLength: 1, maxLength: 24, size: "max" }),
        fc.integer({ min: 8, max: 256 }),
        (pieces, maxChars) => {
          const raw = pieces.join("");
          const sanitized = sanitizeTerminalSnippetText(raw, maxChars);
          expect(sanitized.text.length).toBeLessThanOrEqual(
            Math.min(maxChars, TERMINAL_COMPOSER_SNIPPET_MAX_CHARS),
          );
          expect(sanitized.text).not.toContain("\x1b");
          expect(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f-\x9f]/.test(sanitized.text)).toBe(false);
          expect(/^[\uDC00-\uDFFF]/.test(sanitized.text)).toBe(false);

          const formatted = formatTerminalSnippetForComposer(raw, { maxChars, label: "zsh" });
          if (!formatted) return;
          const lines = formatted.split("\n");
          const openFence = lines[1] ?? "";
          const closeFence = lines.at(-1) ?? "";
          expect(openFence.endsWith("text")).toBe(true);
          const fenceTicks = openFence.slice(0, -"text".length);
          expect(fenceTicks).toBe(closeFence);
          expect(fenceTicks.length).toBeGreaterThanOrEqual(3);
          const body = lines.slice(2, -1).join("\n");
          expect(body).not.toContain(fenceTicks);
          expect(formatted).not.toContain("\x1b");
        },
      ),
      { numRuns: 50 },
    );
  });
});
