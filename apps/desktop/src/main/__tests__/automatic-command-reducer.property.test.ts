import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildAutomaticCommandWrapper,
  buildAutomaticHelperInput,
  buildDeterministicCommandDigest,
  classifyAutomaticCommandEligibility,
  isInspectionCommand,
  type AutomaticCommandBackend,
} from "../token-miser/automatic-command-reducer";
import {
  buildCodexPreToolUseRewriteOutput,
  parseCodexPostToolUsePayload,
  parseCodexPreToolUsePayload,
} from "../token-miser/token-miser-hook-bridge";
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
  it("always skips Windows, daemons/background commands, interactive tty, source reads, protected instructions, interactive tools, and already-wrapped commands", () => {
    const backendArb = fc.constantFrom<AutomaticCommandBackend>("claude", "acp:antigravity", "codex");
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

        expect(classifyAutomaticCommandEligibility({
          backend,
          command: "node --test noisy.test.mjs",
          tty: true,
          platform: "darwin",
        })).toEqual({ eligible: false, reason: "interactive_tty" });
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
    expect(classifyAutomaticCommandEligibility({
      backend: "codex",
      command: "cd apps/desktop && pnpm test",
      platform: "darwin",
    })).toEqual({ eligible: true, shellMode: "subshell" });
  });

  it("recognizes export/env-prefixed literal file reads and inspection commands across backends without misclassifying non-reads or command substitution", () => {
    const backendArb = fc.constantFrom<AutomaticCommandBackend>("codex", "claude", "acp:antigravity");
    const envPreambleArb = fc.constantFrom(
      "export RUSTC_WRAPPER=sccache CARGO_BUILD_JOBS=4",
      "export RUSTC_WRAPPER=sccache \\\n  CARGO_BUILD_JOBS=4",
      "export RUSTC_WRAPPER=sccache CARGO_BUILD_JOBS=4 PATH=\"$HOME/.cargo/bin:$PATH\"",
      "export FOO='bar baz' QUX=1",
      "RUSTC_WRAPPER=sccache CARGO_BUILD_JOBS=4",
      "export A=1; cd apps/desktop",
    );
    const sepArb = fc.constantFrom("; ", " && ", "\n");
    const readCmdArb = fc.constantFrom(
      "sed -n '1,200p' src/main.rs",
      "cat src/app.ts",
      "cat -n src/app.ts",
      "head -n 80 src/app.ts",
      "head -n80 src/app.ts",
      "tail -n 80 src/app.ts",
      "tail -n+20 src/app.ts",
      "nl -ba src/main.rs",
      "nl -ba src/main.rs | sed -n '1,200p'",
      "sed -n '1,120p' src/a.rs; sed -n '1,120p' src/b.rs",
    );
    const inspectionTailArb = fc.constantFrom(
      "sed -n '1,200p' src/main.rs; rg -n foo src/",
      "rg -n foo src/ || true",
      "grep -n bar src/app.ts || :",
      "git diff HEAD~1",
      "rg -n \"tokenMiser\" apps/desktop/src/",
      "git status && git log -n 5 --oneline",
    );

    fc.assert(
      fc.property(backendArb, envPreambleArb, sepArb, readCmdArb, (backend, preamble, sep, readCmd) => {
        const command = `${preamble}${sep}${readCmd}`;
        expect(classifyAutomaticCommandEligibility({
          backend,
          command,
          platform: "darwin",
        })).toEqual({ eligible: false, reason: "literal_file_read" });
        expect(isInspectionCommand(command)).toBe(true);
      }),
      { numRuns: 60 },
    );

    fc.assert(
      fc.property(envPreambleArb, sepArb, inspectionTailArb, (preamble, sep, inspection) => {
        const command = `${preamble}${sep}${inspection}`;
        expect(isInspectionCommand(command)).toBe(true);
      }),
      { numRuns: 40 },
    );

    // Non-read commands with export prefixes remain eligible and are NOT inspection commands.
    for (const nonRead of [
      "export RUSTC_WRAPPER=sccache CARGO_BUILD_JOBS=4; cargo test",
      "RUSTC_WRAPPER=sccache; pnpm test",
      "export X=$(cat huge.log); sed -n '1,20p' src/app.ts",
      "export X=`date`; cat src/app.ts",
      "export -p; cat src/app.ts",
      "sed -n \"$(noisy_cmd)\" src/app.ts",
      "sed -n \"`noisy_cmd`\" src/app.ts",
      "cd \"$(noisy_cmd)\" && cat src/app.ts",
      "cd `noisy_cmd` && sed -n '1,20p' src/app.ts",
      "true",
      ":",
    ]) {
      expect(classifyAutomaticCommandEligibility({
        backend: "codex",
        command: nonRead,
        platform: "darwin",
      })).toEqual({ eligible: true, shellMode: "subshell" });
      expect(isInspectionCommand(nonRead)).toBe(false);
    }

    // Scaling guard: repeated `nl` flags with a non-matching tail must stay strictly linear
    // (pre-fix overlapping `nl` flag alternations triggered O(2^k) catastrophic backtracking).
    const adversarialNl = `nl${" -a 1".repeat(26)} $x`;
    const t0 = performance.now();
    expect(classifyAutomaticCommandEligibility({
      backend: "codex",
      command: adversarialNl,
      platform: "darwin",
    })).toEqual({ eligible: true, shellMode: "subshell" });
    expect(performance.now() - t0).toBeLessThan(50);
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
          if (shellMode === "subshell") {
            expect(wrapped).toContain("__tm_w=0");
            expect(wrapped).toContain("exec >|");
            // Command must never be duplicated in the subshell wrapper.
            expect(wrapped.split(command)).toHaveLength(2);
          }
          expect(classifyAutomaticCommandEligibility({
            backend: "claude",
            command: wrapped,
            platform: "darwin",
          })).toEqual({ eligible: false, reason: "already_wrapped" });
          expect(classifyAutomaticCommandEligibility({
            backend: "codex",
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

  it("enforces the upstream Codex PreToolUse/PostToolUse wire contract across generated payloads", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 60 }).filter((s) => s.trim().length > 0),
        fc.string({ minLength: 1, maxLength: 60 }).filter((s) => s.trim().length > 0),
        fc.string({ minLength: 1, maxLength: 120 }).filter((s) => s.trim().length > 0),
        fc.boolean(),
        (sessionId, toolUseId, command, tty) => {
          const parsedPre = parseCodexPreToolUsePayload({
            hook_event_name: "PreToolUse",
            session_id: sessionId,
            turn_id: "turn-1",
            tool_name: "Bash",
            tool_use_id: toolUseId,
            tool_input: { command, tty },
          });
          expect(parsedPre).toBeDefined();
          expect(parsedPre!.threadId).toBe(sessionId.trim());
          expect(parsedPre!.toolUseId).toBe(toolUseId.trim());
          expect(parsedPre!.command).toBe(command);
          expect(parsedPre!.tty).toBe(tty);

          const rewrite = buildCodexPreToolUseRewriteOutput(parsedPre!.toolInput, `wrapped:${command}`);
          expect(rewrite.hookSpecificOutput.hookEventName).toBe("PreToolUse");
          expect(rewrite.hookSpecificOutput.permissionDecision).toBe("allow");
          expect(typeof rewrite.hookSpecificOutput.updatedInput.command).toBe("string");
          expect(rewrite.hookSpecificOutput.updatedInput.command).toBe(`wrapped:${command}`);

          // Non-Bash tools must always fail open (undefined).
          expect(parseCodexPreToolUsePayload({
            hook_event_name: "PreToolUse",
            session_id: sessionId,
            turn_id: "turn-1",
            tool_name: "apply_patch",
            tool_use_id: toolUseId,
            tool_input: { command },
          })).toBeUndefined();

          const parsedPost = parseCodexPostToolUsePayload({
            hook_event_name: "PostToolUse",
            session_id: sessionId,
            turn_id: "turn-1",
            tool_name: "Bash",
            tool_use_id: toolUseId,
            tool_response: "ok",
          });
          expect(parsedPost).toEqual({
            threadId: sessionId.trim(),
            toolUseId: toolUseId.trim(),
            toolResponse: "ok",
          });
        },
      ),
      { numRuns: 40 },
    );
  });
});
