import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AutomaticCommandTokenMiser,
  buildAutomaticCommandWrapper,
  buildAutomaticHelperInput,
  buildDeterministicCommandDigest,
  classifyAutomaticCommandEligibility,
  type AutomaticCommandBackend,
} from "../token-miser/automatic-command-reducer";
import {
  extractStructuredSearchSummary,
  formatTouchedFileLabels,
} from "../token-miser/automatic-command-context";
import {
  estimateTokenCount,
  takeUtf8Prefix,
  TOKEN_MISER_ANTIGRAVITY_MODEL_VISIBLE_CAP_BYTES,
  TOKEN_MISER_CLAUDE_ERROR_MODEL_VISIBLE_CAP_BYTES,
  TOKEN_MISER_CLAUDE_MODEL_VISIBLE_CAP_BYTES,
  TOKEN_MISER_MODEL_VISIBLE_CAP_BYTES,
  tokenMiserProviderModelVisibleCapBytes,
  utf8ByteLength,
} from "../token-miser/token-miser-types";

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("automatic command Token Miser properties", () => {
  it("always skips Windows, daemons/background commands, source reads, protected instructions, interactive tools, and already-wrapped commands", () => {
    const backendArb = fc.constantFrom<AutomaticCommandBackend>("claude", "acp:antigravity");
    const sourcePathArb = fc.constantFrom(
      "src/app.ts",
      "apps/desktop/src/main/index.ts",
      "README.md",
      "AGENTS.md",
      "CLAUDE.md",
      ".agents/skills/foo/SKILL.md",
      "package.json",
    );
    const readerArb = fc.constantFrom("cat", "head -n 50", "tail -n 50", "nl -ba", "sed -n '1,40p'");

    fc.assert(
      fc.property(backendArb, readerArb, sourcePathArb, (backend, reader, filePath) => {
        const readCmd = `${reader} ${filePath}`;
        expect(classifyAutomaticCommandEligibility({
          backend,
          command: readCmd,
          platform: "darwin",
        }).eligible).toBe(false);

        expect(classifyAutomaticCommandEligibility({
          backend,
          command: "node --test noisy.test.mjs",
          platform: "win32",
        })).toEqual({ eligible: false, reason: "unsupported_platform" });

        expect(classifyAutomaticCommandEligibility({
          backend,
          command: "node --test noisy.test.mjs",
          isDaemon: true,
          platform: "darwin",
        })).toEqual({ eligible: false, reason: "background_or_daemon" });

        expect(classifyAutomaticCommandEligibility({
          backend,
          command: "node --test noisy.test.mjs",
          runInBackground: true,
          platform: "darwin",
        })).toEqual({ eligible: false, reason: "background_or_daemon" });
      }),
      { numRuns: 60 },
    );

    // Explicit counterexamples for interactive tools, trailing &, and idempotency guards.
    for (const cmd of [
      "vim src/a.ts",
      "less out.log",
      "ssh host",
      "top",
      "node --test &",
      "cat /tmp/pwragent-tm-123/out",
    ]) {
      expect(classifyAutomaticCommandEligibility({
        backend: "claude",
        command: cmd,
        platform: "darwin",
      }).eligible).toBe(false);
    }

    // Claude preserves shell state via brace group when command mutates cwd/env without exit/exec,
    // skips shell-state-with-exit to avoid killing the persistent shell, and Antigravity uses subshell.
    expect(classifyAutomaticCommandEligibility({
      backend: "claude",
      command: "cd apps/desktop && pnpm test",
      platform: "darwin",
    })).toEqual({ eligible: true, shellMode: "brace" });
    expect(classifyAutomaticCommandEligibility({
      backend: "claude",
      command: "cd apps/desktop && exit 1",
      platform: "darwin",
    })).toEqual({ eligible: false, reason: "shell_state_with_exit" });
    expect(classifyAutomaticCommandEligibility({
      backend: "acp:antigravity",
      command: "cd apps/desktop && pnpm test",
      platform: "darwin",
    })).toEqual({ eligible: true, shellMode: "subshell" });
  });

  it("caps digests at each provider's model-visible cap, preserves failure details, and guarantees strict net savings", () => {
    expect(tokenMiserProviderModelVisibleCapBytes("codex")).toBe(TOKEN_MISER_MODEL_VISIBLE_CAP_BYTES);
    expect(tokenMiserProviderModelVisibleCapBytes("acp:antigravity")).toBe(TOKEN_MISER_ANTIGRAVITY_MODEL_VISIBLE_CAP_BYTES);
    expect(tokenMiserProviderModelVisibleCapBytes("claude", { exitCode: 0 })).toBe(TOKEN_MISER_CLAUDE_MODEL_VISIBLE_CAP_BYTES);
    expect(tokenMiserProviderModelVisibleCapBytes("claude", { exitCode: 1 })).toBe(TOKEN_MISER_CLAUDE_ERROR_MODEL_VISIBLE_CAP_BYTES);

    fc.assert(
      fc.property(
        fc.constantFrom<"codex" | "claude" | "acp:antigravity">("codex", "claude", "acp:antigravity"),
        fc.integer({ min: 40, max: 500 }),
        fc.constantFrom(0, 1),
        (backend, repeatCount, exitCode) => {
          const capBytes = tokenMiserProviderModelVisibleCapBytes(backend, { exitCode });
          const noise = "ok 1 - passing noisy fixture line with repetitive stdout padding 0123456789abcdef\n".repeat(repeatCount);
          const failure = exitCode !== 0 ? "AssertionError [ERR_ASSERTION]: expected 42 to equal 43 at noisy.test.mjs:19:7\n" : "";
          const rawOutput = `${noise}${failure}not ok 2 - failing case\n`;
          const rawBytes = Buffer.byteLength(rawOutput, "utf8");
          const effectiveBaseline = Math.min(rawBytes, capBytes);

          const digest = buildDeterministicCommandDigest({
            command: "node --test noisy.test.mjs",
            exitCode,
            output: rawOutput,
            handle: "o1",
            providerCapBytes: capBytes,
          });
          if (digest) {
            expect(digest.replacementBytes).toBeLessThan(effectiveBaseline);
            expect(estimateTokenCount(digest.replacementBytes)).toBeLessThan(estimateTokenCount(effectiveBaseline));
            expect(digest.text).toContain("Output reference: o1");
            if (exitCode !== 0) {
              expect(digest.text).toContain("AssertionError");
            }
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it("always generates idempotent wrapper scripts that preserve exit status without bare exit", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<"subshell" | "brace">("subshell", "brace"),
        fc.constantFrom("echo hi", "node --test noisy.test.mjs", "pnpm test -- --reporter=verbose"),
        (shellMode, command) => {
          const wrapped = buildAutomaticCommandWrapper({
            command,
            shellMode,
            outPath: "/tmp/pwragent-tm-1-slot-out",
            donePath: "/tmp/pwragent-tm-1-slot-done",
            respPath: "/tmp/pwragent-tm-1-slot-resp",
            readyPath: "/tmp/pwragent-tm-1-slot-ready",
          });
          expect(wrapped).toContain('(exit "$__tm_rc")');
          expect(classifyAutomaticCommandEligibility({
            backend: "claude",
            command: wrapped,
            platform: "darwin",
          })).toEqual({ eligible: false, reason: "already_wrapped" });
        },
      ),
      { numRuns: 20 },
    );
  });

  it("preserves UTF-8 byte caps and valid surrogate boundaries on CJK, Arabic, RTL, and emoji outputs", () => {
    const samples = fc.constantFrom(
      "日本語のテスト失敗: 期待値 42 と実際値 43 が一致しません。",
      "中文构建错误：无法解析模块 ./组件/按钮.tsx",
      "한국어 로그 출력: 서버 연결 시간이 초과되었습니다 (3000ms)",
      "خطأ في الاختبار: القيمة المتوقعة ٤٢ لا تساوي ٤٣",
      "مَرْحَبًا بِكُمْ فِي اخْتِبَارِ اللُّغَةِ الْعَرَبِيَّةِ",
      "שגיאה בבדיקה: ערך לא תקין בקובץ src/בדיקה.ts",
      "👨‍👩‍👧‍👦🚀🔥 𠮷野家 𠀋𡈽",
      "\u202Ertl-override-text\u202C normal text",
    );

    fc.assert(
      fc.property(samples, fc.integer({ min: 0, max: 240 }), (sample, maxBytes) => {
        const prefix = takeUtf8Prefix(sample, maxBytes);
        expect(utf8ByteLength(prefix)).toBeLessThanOrEqual(maxBytes);
        expect(sample.startsWith(prefix)).toBe(true);
        expect(hasLoneSurrogate(prefix)).toBe(false);
        expect(prefix.includes("\uFFFD")).toBe(false);
      }),
      { numRuns: 40 },
    );

    fc.assert(
      fc.property(
        fc.constantFrom<"codex" | "claude" | "acp:antigravity">("codex", "claude", "acp:antigravity"),
        samples,
        fc.integer({ min: 45, max: 160 }),
        (backend, sample, count) => {
          const cap = tokenMiserProviderModelVisibleCapBytes(backend);
          const output = `${sample}\n`.repeat(count);
          const digest = buildDeterministicCommandDigest({
            command: `echo ${sample}`,
            exitCode: 1,
            output,
            handle: "o1",
            providerCapBytes: cap,
          });
          if (digest) {
            expect(utf8ByteLength(digest.text)).toBe(digest.replacementBytes);
            expect(digest.replacementBytes).toBeLessThan(Math.min(utf8ByteLength(output), cap));
            expect(hasLoneSurrogate(digest.text)).toBe(false);
            expect(digest.text.includes("\uFFFD")).toBe(false);
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  it("buildAutomaticHelperInput respects byte ceiling, preserves full <=cap output, and never corrupts UTF-8", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 0, maxLength: 6_000 }),
        fc.integer({ min: 512, max: 4_096 }),
        (output, maxBytes) => {
          const result = buildAutomaticHelperInput({ output, maxBytes });
          expect(utf8ByteLength(result)).toBeLessThanOrEqual(maxBytes);
          expect(result.includes("\uFFFD")).toBe(output.includes("\uFFFD"));
          if (utf8ByteLength(output) <= maxBytes && !output.includes("\u001b")) {
            expect(result).toBe(output);
          }
        },
      ),
      { numRuns: 40 },
    );
  });

  it("extracts middle-buried touched-file warnings or confirms 0 warnings before middle truncation while honoring byte caps", () => {
    const fileArb = fc.constantFrom(
      "apps/desktop/src/renderer/TranscriptList.tsx",
      "apps/desktop/e2e/renderer-layout/transcript.spec.ts",
      "packages/shared/src/router-core.ts",
      "apps/desktop/src/main/token-miser/automatic-command-reducer.ts",
    );
    fc.assert(
      fc.property(
        fileArb,
        fc.boolean(),
        fc.integer({ min: 1_536, max: 6_144 }),
        (touchedPath, hasMiddleWarning, maxBytes) => {
          const filler = "! eslint(no-unused-vars): unused var\n   ,-[src/unrelated/other.ts:10:5]\n  help: remove binding\n\n".repeat(90);
          const middleHit = hasMiddleWarning
            ? `! eslint(react-hooks/exhaustive-deps): missing dep in touched file\n   ,-[${touchedPath}:215:9]\n  help: add missing dependency\n\n`
            : "";
          const output = `${filler}${middleHit}${filler}`;
          const result = buildAutomaticHelperInput({
            output,
            command: "OXLINT_THREADS=4 pnpm lint:oxlint",
            touchedFiles: [`/Users/dev/repo/${touchedPath}`],
            maxBytes,
          });
          expect(utf8ByteLength(result)).toBeLessThanOrEqual(maxBytes);
          expect(hasLoneSurrogate(result)).toBe(false);
          expect(result.includes("\uFFFD")).toBe(false);
          const label = formatTouchedFileLabels([`/Users/dev/repo/${touchedPath}`])[0]!;
          expect(result).not.toContain("/Users/dev/");
          if (hasMiddleWarning) {
            expect(result).toContain(`${touchedPath}:215:9`);
            expect(result).toContain("missing dep in touched file");
          } else {
            expect(result).toContain(`0 warnings/errors in touched files: [${label}]`);
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  it("extractStructuredSearchSummary counts production and __tests__ hits accurately, puts production file:line first, and respects byte caps", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 30 }),
        fc.integer({ min: 1, max: 40 }),
        fc.integer({ min: 512, max: 4_096 }),
        (prodHits, testHits, maxBytes) => {
          const lines: string[] = [];
          // Put test lines FIRST in raw rg output to verify production hits are hoisted ahead of them.
          for (let i = 0; i < testHits; i++) {
            lines.push(`apps/desktop/src/renderer/__tests__/transcript-list.test.tsx:${10 + i}: scrollIntoView mock ${i}`);
          }
          for (let i = 0; i < prodHits; i++) {
            lines.push(`apps/desktop/src/renderer/TranscriptList.tsx:${100 + i}: scrollIntoView({ block: "nearest" });`);
          }
          const summary = extractStructuredSearchSummary({ lines, maxBytes });
          expect(summary).toBeDefined();
          expect(summary!.productionHitCount).toBe(prodHits);
          expect(summary!.testHitCount).toBe(testHits);
          expect(utf8ByteLength(summary!.text)).toBeLessThanOrEqual(maxBytes);
          const prodIdx = summary!.text.indexOf("Production matches");
          const testIdx = summary!.text.indexOf("Test matches");
          expect(prodIdx).toBeGreaterThanOrEqual(0);
          expect(testIdx).toBeGreaterThan(prodIdx);
          expect(summary!.text).toContain("TranscriptList.tsx:100:");
          expect(summary!.text).toContain(`${testHits} hit`);
        },
      ),
      { numRuns: 40 },
    );
  });

  it("bounds in-memory per-turn touched files at 32 entries, isolates turns, and clears on endTurn", async () => {
    const reducer = new AutomaticCommandTokenMiser({
      store: {} as never,
      isEnabledForThread: async () => false,
    });
    try {
      fc.assert(
        fc.property(
          fc.integer({ min: 35, max: 60 }),
          (count) => {
            const paths = Array.from({ length: count }, (_, i) => `/repo/src/file-${i}.ts`);
            reducer.recordTouchedFiles({
              backend: "acp:antigravity",
              threadId: "t-prop",
              turnId: "turn-a",
              paths,
            });
            const tracked = reducer.getTouchedFiles("acp:antigravity", "t-prop", "turn-a");
            expect(tracked.length).toBeLessThanOrEqual(32);
            expect(tracked.length).toBe(32);
            // Most recently touched file is always retained.
            expect(tracked[tracked.length - 1]).toBe(`/repo/src/file-${count - 1}.ts`);
            // Other turns and backends remain isolated.
            expect(reducer.getTouchedFiles("acp:antigravity", "t-prop", "turn-b")).toEqual([]);
            expect(reducer.getTouchedFiles("claude", "t-prop", "turn-a")).toEqual([]);
          },
        ),
        { numRuns: 15 },
      );
      await reducer.endTurn("acp:antigravity", "t-prop", "turn-a");
      expect(reducer.getTouchedFiles("acp:antigravity", "t-prop", "turn-a")).toEqual([]);
    } finally {
      await reducer.close();
    }
  });
});
