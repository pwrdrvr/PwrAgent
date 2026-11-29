import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MAX_SYNTAX_HIGHLIGHT_CHARS,
  MAX_SYNTAX_HIGHLIGHT_LINE_LENGTH,
  MAX_SYNTAX_HIGHLIGHT_LINES,
  ensureSyntaxLanguage,
  formatCodeLanguageLabel,
  getCachedSyntaxHighlight,
  highlightCodeAsync,
  highlightCodeSync,
  inferSyntaxLanguageFromPath,
  isHighlightableCode,
  normalizeSyntaxLanguage,
  type SupportedSyntaxLanguage,
} from "../syntax-highlight";

const CODE_LINE_ARB = fc.stringMatching(/^[a-zA-Z0-9 _.:/()[\]{}=+\-*"'`,;<>!?]{0,48}$/);
const LANG_ARB = fc.constantFrom<SupportedSyntaxLanguage>(
  "typescript",
  "javascript",
  "json",
  "bash",
  "python",
  "rust",
  "diff",
);

describe("syntax-highlight", () => {
  it("normalizes fenced language classes, aliases, and metadata suffixes", () => {
    expect(normalizeSyntaxLanguage("language-ts")).toBe("typescript");
    expect(normalizeSyntaxLanguage("language-TSX {1,3}")).toBe("tsx");
    expect(normalizeSyntaxLanguage("  language-sh:title.sh ")).toBe("bash");
    expect(normalizeSyntaxLanguage("language-yml")).toBe("yaml");
    expect(normalizeSyntaxLanguage("language-c++")).toBe("cpp");
    expect(normalizeSyntaxLanguage("language-unknown-xyz")).toBeUndefined();
    expect(normalizeSyntaxLanguage(undefined)).toBeUndefined();

    expect(formatCodeLanguageLabel("language-ts")).toBe("typescript");
    expect(formatCodeLanguageLabel("language-cpp")).toBe("c++");
    expect(formatCodeLanguageLabel("language-dockerfile")).toBe("dockerfile");
    expect(formatCodeLanguageLabel("language-plaintext")).toBeUndefined();
    expect(formatCodeLanguageLabel("language-text")).toBeUndefined();
    expect(formatCodeLanguageLabel("language-customlang")).toBe("customlang");
  });

  it("infers syntax languages from POSIX and Windows file paths", () => {
    expect(inferSyntaxLanguageFromPath("/repo/apps/desktop/src/App.tsx")).toBe("tsx");
    expect(inferSyntaxLanguageFromPath("C:\\repo\\scripts\\build.mjs")).toBe("javascript");
    expect(inferSyntaxLanguageFromPath("/repo/Dockerfile")).toBe("docker");
    expect(inferSyntaxLanguageFromPath("/repo/Makefile")).toBe("make");
    expect(inferSyntaxLanguageFromPath("/repo/.zshrc")).toBe("bash");
    expect(inferSyntaxLanguageFromPath("/repo/README.md")).toBe("markdown");
    expect(inferSyntaxLanguageFromPath("/repo/no-extension")).toBeUndefined();
    expect(inferSyntaxLanguageFromPath(undefined)).toBeUndefined();
  });

  it("guards language and path lookup tables against Object.prototype keys", () => {
    for (const protoKey of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]) {
      expect(normalizeSyntaxLanguage(`language-${protoKey}`)).toBeUndefined();
      expect(normalizeSyntaxLanguage(protoKey)).toBeUndefined();
      expect(inferSyntaxLanguageFromPath(`/repo/${protoKey}`)).toBeUndefined();
      expect(inferSyntaxLanguageFromPath(`/repo/file.${protoKey}`)).toBeUndefined();
      const label = formatCodeLanguageLabel(`language-${protoKey}`);
      expect(typeof label === "string" || label === undefined).toBe(true);
    }
  });

  it("supports non-caching tokenization so streaming deltas never evict settled cache entries", async () => {
    await ensureSyntaxLanguage("typescript");
    const ephemeral = "const streamingChunk_unique_987654321 = 1;";
    const tokens = highlightCodeSync(ephemeral, "typescript", { cache: false });
    expect(tokens).toBeDefined();
    expect(getCachedSyntaxHighlight(ephemeral, "typescript")).toBeUndefined();
  });

  it("enforces character, line-count, and single-line-length safety caps", () => {
    expect(isHighlightableCode("")).toBe(false);
    expect(isHighlightableCode("const x = 1;")).toBe(true);
    expect(isHighlightableCode("a".repeat(MAX_SYNTAX_HIGHLIGHT_LINE_LENGTH))).toBe(true);
    expect(isHighlightableCode("a".repeat(MAX_SYNTAX_HIGHLIGHT_LINE_LENGTH + 1))).toBe(false);

    const atLineCap = Array.from({ length: MAX_SYNTAX_HIGHLIGHT_LINES }, () => "x").join("\n");
    expect(isHighlightableCode(atLineCap)).toBe(true);
    expect(isHighlightableCode(`${atLineCap}\nx`)).toBe(false);

    const overCharCap = Array.from(
      { length: Math.ceil(MAX_SYNTAX_HIGHLIGHT_CHARS / 100) + 2 },
      () => "a".repeat(100),
    ).join("\n");
    expect(isHighlightableCode(overCharCap)).toBe(false);
  });

  it("highlights TypeScript using theme CSS variables without raw hex colors", async () => {
    const sample = [
      "export function greet(name: string): string {",
      "  const count = 42;",
      "  // Greeting message",
      "  return `Hello, ${name} (${count})`;",
      "}",
    ].join("\n");

    const lines = await highlightCodeAsync(sample, "typescript");
    expect(lines).toBeDefined();
    expect(lines).toHaveLength(5);
    expect(lines!.map((line) => line.map((token) => token.content).join("")).join("\n")).toBe(
      sample,
    );

    const coloredTokens = lines!.flat().filter((token) => Boolean(token.color));
    expect(coloredTokens.length).toBeGreaterThan(3);
    for (const token of coloredTokens) {
      expect(token.color).toMatch(/^var\(--syntax-[a-z-]+\)$/);
    }

    // Subsequent sync calls hit the bounded LRU cache immediately.
    expect(highlightCodeSync(sample, "typescript")).toBe(lines);
  });

  it("preserves exact text and emits only CSS-var colors across arbitrary snippets", async () => {
    await Promise.all([
      ensureSyntaxLanguage("typescript"),
      ensureSyntaxLanguage("javascript"),
      ensureSyntaxLanguage("json"),
      ensureSyntaxLanguage("bash"),
      ensureSyntaxLanguage("python"),
      ensureSyntaxLanguage("rust"),
      ensureSyntaxLanguage("diff"),
    ]);

    fc.assert(
      fc.property(
        LANG_ARB,
        fc.array(CODE_LINE_ARB, { minLength: 1, maxLength: 6 }),
        (language, rawLines) => {
          const code = rawLines.join("\n");
          if (!code) {
            expect(highlightCodeSync(code, language)).toBeUndefined();
            return;
          }
          const highlighted = highlightCodeSync(code, language);
          expect(highlighted).toBeDefined();
          expect(highlighted).toHaveLength(rawLines.length);
          const reconstructed = highlighted!
            .map((line) => line.map((token) => token.content).join(""))
            .join("\n");
          expect(reconstructed).toBe(code);
          for (const token of highlighted!.flat()) {
            if (token.color !== undefined) {
              expect(token.color).toMatch(/^var\(--syntax-[a-z-]+\)$/);
            }
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});
