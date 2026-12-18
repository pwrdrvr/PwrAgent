import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MAX_SYNTAX_HIGHLIGHT_CHARS,
  MAX_SYNTAX_HIGHLIGHT_LINE_LENGTH,
  MAX_SYNTAX_HIGHLIGHT_LINES,
  ensureSyntaxLanguage,
  formatCodeLanguageLabel,
  getCachedSyntaxHighlight,
  getSyntaxHighlightCacheStats,
  highlightCodeAsync,
  highlightCodeSync,
  inferSyntaxLanguageFromPath,
  isHighlightableCode,
  normalizeSyntaxLanguage,
  streamHighlightDebounceMs,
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

  it("scales streaming debounce monotonically by block size and enforces bounded LRU cache limits", async () => {
    expect(streamHighlightDebounceMs(500)).toBeLessThanOrEqual(streamHighlightDebounceMs(4_000));
    expect(streamHighlightDebounceMs(4_000)).toBeLessThan(streamHighlightDebounceMs(12_000));
    expect(streamHighlightDebounceMs(12_000)).toBeLessThan(streamHighlightDebounceMs(32_000));

    await ensureSyntaxLanguage("typescript");
    // Insert > maxEntries distinct blocks and verify both entry-count and char budgets hold.
    const { maxEntries, maxChars } = getSyntaxHighlightCacheStats();
    for (let index = 0; index < maxEntries + 24; index += 1) {
      highlightCodeSync(`const lruProbe_${index} = ${index};`, "typescript");
    }
    const stats = getSyntaxHighlightCacheStats();
    expect(stats.entries).toBeLessThanOrEqual(maxEntries);
    expect(stats.chars).toBeLessThanOrEqual(maxChars);
    expect(stats.chars).toBeGreaterThan(0);
    // Oldest entry must have been evicted while newest remains cached.
    expect(getCachedSyntaxHighlight("const lruProbe_0 = 0;", "typescript")).toBeUndefined();
    expect(
      getCachedSyntaxHighlight(
        `const lruProbe_${maxEntries + 23} = ${maxEntries + 23};`,
        "typescript",
      ),
    ).toBeDefined();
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

  it("preserves Arabic, Hebrew, CJK, combining marks, ZWJ emoji, and flags verbatim", async () => {
    const unicodeSnippets: Array<{ lang: SupportedSyntaxLanguage; code: string }> = [
      {
        lang: "typescript",
        code: [
          'const arabic = "مَرْحَبًا بِكُمْ — ملف/تجربة.ts";',
          'const hebrew = "שָׁלוֹם עוֹלָם (בדיקה)";',
          'const cjk = "日本語テスト / 中文注释 / 한국어 / 葛\u{E0100}";',
          'const emoji = "👨‍👩‍👧‍👦 🇺🇸 café cafe\u0301";',
        ].join("\n"),
      },
      {
        lang: "json",
        code: '{\n  "مرحبا": "שָׁלוֹם",\n  "日本語": "한국어 🇺🇸"\n}',
      },
      {
        lang: "python",
        code: '# تعليق عربي / הערה בעברית / 日本語コメント\nname = "مَرْحَبًا"',
      },
    ];

    for (const { lang, code } of unicodeSnippets) {
      const lines = await highlightCodeAsync(code, lang);
      expect(lines).toBeDefined();
      const reconstructed = lines!
        .map((line) => line.map((token) => token.content).join(""))
        .join("\n");
      expect(reconstructed).toBe(code);
    }
  });

  it("handles CRLF and bare CR input without miscounting line lengths or dropping text", async () => {
    await ensureSyntaxLanguage("typescript");
    const crlf = "const a = 1;\r\nconst b = 2;";
    const crlfLines = highlightCodeSync(crlf, "typescript");
    expect(crlfLines).toBeDefined();
    expect(crlfLines).toHaveLength(2);
    expect(
      crlfLines!.map((line) => line.map((token) => token.content).join("")).join("\n"),
    ).toBe("const a = 1;\nconst b = 2;");

    // CRLF does not count `\r` toward MAX_SYNTAX_HIGHLIGHT_LINE_LENGTH.
    const maxLineCrlf = `${"a".repeat(MAX_SYNTAX_HIGHLIGHT_LINE_LENGTH)}\r\nb`;
    expect(isHighlightableCode(maxLineCrlf)).toBe(true);
    expect(isHighlightableCode(`${"a".repeat(MAX_SYNTAX_HIGHLIGHT_LINE_LENGTH + 1)}\r\nb`)).toBe(
      false,
    );

    // Over-long line counts separated by CRLF or bare CR both enforce MAX_SYNTAX_HIGHLIGHT_LINES.
    const crlfOverLineCap = Array.from(
      { length: MAX_SYNTAX_HIGHLIGHT_LINES + 1 },
      () => "x",
    ).join("\r\n");
    expect(isHighlightableCode(crlfOverLineCap)).toBe(false);

    const bareCrAtLineCap = Array.from(
      { length: MAX_SYNTAX_HIGHLIGHT_LINES },
      () => "x",
    ).join("\r");
    expect(isHighlightableCode(bareCrAtLineCap)).toBe(true);
    expect(isHighlightableCode(`${bareCrAtLineCap}\rx`)).toBe(false);

    const bareCr = "const a = 1;\rconst b = 2;";
    const bareCrLines = highlightCodeSync(bareCr, "typescript");
    expect(bareCrLines).toBeDefined();
    expect(
      bareCrLines!.map((line) => line.map((token) => token.content).join("")).join("\n"),
    ).toContain("const a = 1;");
    expect(
      bareCrLines!.map((line) => line.map((token) => token.content).join("")).join("\n"),
    ).toContain("const b = 2;");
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
