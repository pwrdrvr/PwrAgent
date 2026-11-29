import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildAutomaticCommandWrapper,
  buildDeterministicCommandDigest,
  classifyAutomaticCommandEligibility,
  type AutomaticCommandBackend,
} from "../token-miser/automatic-command-reducer";
import {
  estimateTokenCount,
  TOKEN_MISER_ANTIGRAVITY_MODEL_VISIBLE_CAP_BYTES,
  TOKEN_MISER_CLAUDE_ERROR_MODEL_VISIBLE_CAP_BYTES,
  TOKEN_MISER_CLAUDE_MODEL_VISIBLE_CAP_BYTES,
  TOKEN_MISER_MODEL_VISIBLE_CAP_BYTES,
  tokenMiserProviderModelVisibleCapBytes,
} from "../token-miser/token-miser-types";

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
});
