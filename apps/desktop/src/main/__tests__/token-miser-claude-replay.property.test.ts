import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

const tokenMiserLogMock = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock("../log", () => ({
  getMainLogger: () => tokenMiserLogMock,
}));

import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import type { BackendClient } from "../app-server/backend-registry-types";
import { buildTokenMiserSubAgentAccounting } from "../app-server/thread-usage-math";
import { ClaudeBackend } from "../claude/claude-backend";
import { claudeTokenMiserHooks } from "../claude/claude-token-miser-hooks";
import { buildDeterministicCommandDigest } from "../token-miser/automatic-command-reducer";
import {
  AUTOMATIC_HELPER_TIMEOUT_MS,
  boundedCommandHelper,
  type CaptureEvidence,
} from "../token-miser/bounded-command-helper";
import type { TokenMiserObjectMetadata } from "../token-miser/token-miser-types";

type FakeClaudeModelTarget = {
  sdkCatalogResolutions?: ReadonlyMap<string, string | undefined>;
  sessions: Map<string, { config: { model?: string }; session: { thread: { model?: string } } }>;
};

function createFakeClaudeTarget(fields: FakeClaudeModelTarget): ClaudeBackend {
  return Object.assign(Object.create(ClaudeBackend.prototype) as ClaudeBackend, fields);
}

function callResolveKnownModel(
  target: FakeClaudeModelTarget,
  model: string | undefined,
): string | undefined {
  return createFakeClaudeTarget(target).resolveKnownModel(model);
}

function callLiveResolvedModel(
  target: FakeClaudeModelTarget,
  threadId: string,
): string | undefined {
  return createFakeClaudeTarget(target).liveResolvedModel(threadId);
}

afterEach(() => {
  vi.useRealTimers();
  tokenMiserLogMock.debug.mockReset();
  tokenMiserLogMock.info.mockReset();
  tokenMiserLogMock.warn.mockReset();
  tokenMiserLogMock.error.mockReset();
});

describe("ClaudeBackend model resolution properties", () => {
  const suffixArb = fc.constantFrom("", "[1m]", "[1M]", "[200k]", "[200K]");
  const aliasArb = fc.constantFrom("default", "opus", "sonnet", "haiku", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5");

  it("never returns empty strings, literal 'default', or trailing [1m]/[200k] suffixes, and resolves chained aliases without looping", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(aliasArb, fc.option(fc.tuple(aliasArb, suffixArb).map(([a, s]) => `${a}${s}`), { nil: undefined })),
          { minLength: 0, maxLength: 8 },
        ),
        fc.oneof(
          fc.constant(undefined),
          fc.constant(""),
          fc.constant("   "),
          fc.constant(", , "),
          fc.constant("[1m]"),
          fc.constant("[200k]"),
          fc.constant("default"),
          fc.constant("default[1m]"),
          fc.constant("default[200k]"),
          fc.tuple(aliasArb, suffixArb).map(([a, s]) => `${a}${s}`),
          fc.array(fc.tuple(aliasArb, suffixArb).map(([a, s]) => `${a}${s}`), { minLength: 1, maxLength: 4 })
            .map((parts) => parts.join(", ")),
        ),
        (catalogEntries, rawModel) => {
          const catalog = new Map<string, string | undefined>(
            catalogEntries.map(([k, v]) => [k.toLowerCase(), v]),
          );
          const target: FakeClaudeModelTarget = {
            sdkCatalogResolutions: catalog,
            sessions: new Map([
              ["t1", { config: { model: rawModel }, session: { thread: { model: undefined } } }],
            ]),
          };

          const resolved = callResolveKnownModel(target, rawModel);
          if (resolved !== undefined) {
            expect(resolved.trim().length).toBeGreaterThan(0);
            for (const part of resolved.split(",")) {
              const p = part.trim();
              expect(p.length).toBeGreaterThan(0);
              expect(p).not.toMatch(/\[(?:1m|200k)\]$/i);
              expect(p.toLowerCase()).not.toBe("default");
            }
          }

          const live = callLiveResolvedModel(target, "t1");
          if (live !== undefined) {
            expect(live.trim().length).toBeGreaterThan(0);
            for (const part of live.split(",")) {
              const p = part.trim();
              expect(p.length).toBeGreaterThan(0);
              expect(p).not.toMatch(/\[(?:1m|200k)\]$/i);
              expect(p.toLowerCase()).not.toBe("default");
            }
          }
        },
      ),
      { numRuns: 40 },
    );
  });

  it("never returns literal 'default' or empty strings when catalog is empty (shrunk counterexample)", () => {
    const target: FakeClaudeModelTarget = {
      sdkCatalogResolutions: new Map(),
      sessions: new Map([
        ["t1", { config: { model: "default" }, session: { thread: {} } }],
        ["t2", { config: { model: "default[1m]" }, session: { thread: {} } }],
      ]),
    };
    expect(callResolveKnownModel(target, "default")).toBeUndefined();
    expect(callResolveKnownModel(target, "default[1m]")).toBeUndefined();
    expect(callResolveKnownModel(target, ", , ")).toBeUndefined();
    expect(callResolveKnownModel(target, "[1m]")).toBeUndefined();
    expect(callLiveResolvedModel(target, "t1")).toBeUndefined();
    expect(callLiveResolvedModel(target, "t2")).toBeUndefined();
  });

  it("follows chained catalog aliases (e.g. default -> opus[1m] -> claude-opus-5-5)", () => {
    const target: FakeClaudeModelTarget = {
      sdkCatalogResolutions: new Map([
        ["default", "opus[1m]"],
        ["opus", "claude-opus-5-5[1m]"],
      ]),
      sessions: new Map([
        ["t-default", { config: { model: "default[1m]" }, session: { thread: {} } }],
        ["t-empty", { config: {}, session: { thread: {} } }],
      ]),
    };

    expect(callResolveKnownModel(target, "default")).toBe("claude-opus-5-5");
    expect(callResolveKnownModel(target, "default[1m]")).toBe("claude-opus-5-5");
    expect(callLiveResolvedModel(target, "t-default")).toBe("claude-opus-5-5");
    expect(callLiveResolvedModel(target, "t-empty")).toBe("claude-opus-5-5");
  });

  it("scales linearly in catalog lookups with comma-separated model count (n, 2n, 4n)", () => {
    const counts: number[] = [];
    for (const n of [10, 20, 40]) {
      let lookups = 0;
      const base = new Map<string, string | undefined>([
        ["opus", "claude-opus-5-5"],
        ["sonnet", "claude-sonnet-5-5"],
        ["haiku", "claude-haiku-5-5"],
      ]);
      const instrumented: ReadonlyMap<string, string | undefined> = {
        get: (key: string) => {
          lookups += 1;
          return base.get(key);
        },
        has: (key: string) => base.has(key),
        forEach: base.forEach.bind(base),
        entries: base.entries.bind(base),
        keys: base.keys.bind(base),
        values: base.values.bind(base),
        [Symbol.iterator]: base[Symbol.iterator].bind(base),
        get size() { return base.size; },
      };
      const target: FakeClaudeModelTarget = {
        sdkCatalogResolutions: instrumented,
        sessions: new Map(),
      };
      const input = Array.from({ length: n }, (_, i) =>
        i % 3 === 0 ? "opus[1m]" : i % 3 === 1 ? "sonnet[200k]" : "haiku",
      ).join(", ");
      const resolved = callResolveKnownModel(target, input);
      expect(resolved).toBeDefined();
      counts.push(lookups);
    }
    // Linear growth: 2n <= 2.2x of n, 4n <= 4.4x of n.
    expect(counts[1]!).toBeLessThanOrEqual(counts[0]! * 2.2);
    expect(counts[2]!).toBeLessThanOrEqual(counts[0]! * 4.4);
  });
});

describe("buildTokenMiserSubAgentAccounting fallback for unpriced Claude aliases", () => {
  function makeParentUsageLine(model: string, createdAt: number): ThreadUsageLineRecord {
    return {
      usageLineId: "line-1",
      backend: "claude",
      threadId: "t1",
      turnId: "turn-1",
      scope: "turn",
      source: "live",
      status: "finalized",
      provider: "anthropic",
      currency: "USD",
      model,
      inputTokens: 10_000,
      cachedInputTokens: 8_000,
      uncachedInputTokens: 2_000,
      outputTokens: 500,
      reasoningOutputTokens: 0,
      totalTokens: 10_500,
      cachedInputCostMicros: 0,
      uncachedInputCostMicros: 0,
      outputCostMicros: 0,
      totalCostMicros: 0,
      priceStatus: "unpriced",
      createdAt,
    };
  }

  it("falls back to priced entry.parentModel when parentUsageLine.model is an unpriced alias or strips [1m]/[200k]", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("opus", "opus[1m]", "opus[200k]", "sonnet[1m]", "claude-opus-5-5[1m]", "claude-opus-5-5[200k]", "claude-opus-5-5"),
        fc.integer({ min: 0, max: 5 }),
        (parentLineModel, cachedReplayCount) => {
          const entry: TokenMiserObjectMetadata = {
            version: 1,
            objectId: "o1",
            threadId: "t1",
            turnId: "turn-1",
            toolUseId: "tu-1",
            toolName: "Bash",
            backend: "claude",
            createdAt: Date.UTC(2026, 10, 1),
            originalCharacters: 40_000,
            baselineParentTokens: 7_500,
            replacementCharacters: 1_200,
            retrievedCharacters: 0,
            summary: { summary: "Output summarized.", usefulDetails: [] },
            replayTrackingVersion: 2,
            cachedReplayCount,
            cachedBaselineTokens: cachedReplayCount * 7_500,
            cachedRevealedTokens: cachedReplayCount * 300,
            parentModel: "claude-opus-5-5",
          };
          const accounting = buildTokenMiserSubAgentAccounting({
            entry,
            parentUsageLine: makeParentUsageLine(parentLineModel, entry.createdAt),
          });
          expect(accounting).toBeDefined();
          expect(accounting!.originalModel).toBe("claude-opus-5-5");
          expect(accounting!.savingsMicros).toBeGreaterThan(0);
        },
      ),
      { numRuns: 30 },
    );
  });

  it("strips [1m]/[200k] suffixes on parentUsageLine.model even without a stamped entry.parentModel", () => {
    for (const suffixed of ["claude-opus-5-5[1m]", "claude-opus-5-5[200k]"]) {
      const entry: TokenMiserObjectMetadata = {
        version: 1,
        objectId: "o-suffix",
        threadId: "t1",
        turnId: "turn-1",
        toolUseId: "tu-1",
        toolName: "Bash",
        backend: "claude",
        createdAt: Date.UTC(2026, 10, 1),
        originalCharacters: 40_000,
        baselineParentTokens: 7_500,
        replacementCharacters: 1_200,
        retrievedCharacters: 0,
        summary: { summary: "Output summarized.", usefulDetails: [] },
        replayTrackingVersion: 2,
      };
      const accounting = buildTokenMiserSubAgentAccounting({
        entry,
        parentUsageLine: makeParentUsageLine(suffixed, entry.createdAt),
      });
      expect(accounting).toBeDefined();
      expect(accounting!.originalModel).toBe("claude-opus-5-5");
      expect(accounting!.savingsMicros).toBeGreaterThan(0);
    }
  });
});

describe("boundedCommandHelper.evaluateAutomatic properties", () => {
  const baseEvidence: CaptureEvidence & { providerCapBytes: number } = {
    command: "pnpm test",
    exitCode: 0,
    bytes: 25_000,
    providerCapBytes: 10_240,
    lines: 500,
    repeatedLines: 100,
    zeroTests: false,
    sample: "sample output",
    detail: "detail output",
  };

  it("never logs duplicate warnings, never logs timeout on thrown errors, never passes through over-cap output, and conserves usage", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          "ok_summarize" as const,
          "ok_pass_through" as const,
          "ok_empty_summary" as const,
          "failed" as const,
          "rejects" as const,
          "timeout_then_failed" as const,
          "timeout_then_ok" as const,
          "lifetime_aborted_before" as const,
          "lifetime_aborted_during" as const,
        ),
        fc.boolean(),
        fc.boolean(),
        async (scenario, hasTokenUsage, exceedsCap) => {
          vi.useFakeTimers();
          tokenMiserLogMock.warn.mockReset();
          tokenMiserLogMock.info.mockReset();

          const onUsage = vi.fn(async () => {});
          let resolveLate: ((value: Awaited<ReturnType<NonNullable<BackendClient["generateStructuredObject"]>>>) => void) | undefined;
          const tokenUsage = hasTokenUsage
            ? { total: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }
            : undefined;

          const codex = {
            generateStructuredObject: vi.fn<NonNullable<BackendClient["generateStructuredObject"]>>(
              async () => {
                if (scenario === "ok_summarize") {
                  return {
                    status: "ok",
                    model: "gpt-6-luna",
                    object: { disposition: "summarize", summary: "3 tests passed." },
                    ...(tokenUsage ? { tokenUsage } : {}),
                  };
                }
                if (scenario === "ok_pass_through") {
                  return {
                    status: "ok",
                    model: "gpt-6-luna",
                    object: { disposition: "pass_through", summary: "Focused diff." },
                    ...(tokenUsage ? { tokenUsage } : {}),
                  };
                }
                if (scenario === "ok_empty_summary") {
                  return {
                    status: "ok",
                    model: "gpt-6-luna",
                    object: { disposition: "summarize", summary: "   " },
                    ...(tokenUsage ? { tokenUsage } : {}),
                  };
                }
                if (scenario === "failed") {
                  return {
                    status: "failed",
                    reason: "provider_error",
                    model: "gpt-6-luna",
                    ...(tokenUsage ? { tokenUsage } : {}),
                  };
                }
                if (scenario === "rejects") {
                  throw new Error("transport_closed");
                }
                return await new Promise((resolve) => {
                  resolveLate = resolve;
                });
              },
            ),
          };
          const settings = {
            resolveTokenMiserGate: () => "none" as const,
            resolveTokenMiserSummarizer: () => "helper" as const,
            resolveDecisionModelSettings: () => ({
              model: "off" as const,
              local: { model: "clef", endpoint: "http://localhost:8040" },
              jev: { model: "jev" },
            }),
            resolveDecisionApiKey: async () => undefined,
            resolveHelperModelSettings: () => ({ defaultModel: "gpt-6-luna", helpers: {} }),
          };
          const helper = boundedCommandHelper(settings, codex, onUsage, {
            origin: "acp:antigravity",
            threadId: "t-mbt",
            claude: {},
          });
          expect(helper?.evaluateAutomatic).toBeDefined();

          const lifetime = new AbortController();
          if (scenario === "lifetime_aborted_before") {
            lifetime.abort();
          }

          const bytes = exceedsCap ? 25_000 : 8_000;
          const pending = helper!.evaluateAutomatic!(
            { ...baseEvidence, bytes, providerCapBytes: 10_240 },
            lifetime.signal,
          );

          if (scenario === "lifetime_aborted_during") {
            await vi.advanceTimersByTimeAsync(1_000);
            lifetime.abort();
          } else if (scenario === "timeout_then_failed" || scenario === "timeout_then_ok") {
            await vi.advanceTimersByTimeAsync(AUTOMATIC_HELPER_TIMEOUT_MS + 10);
          }

          const decision = await pending;

          // Settle late helper completion if any.
          if (resolveLate) {
            if (scenario === "timeout_then_ok") {
              resolveLate({
                status: "ok",
                model: "gpt-6-luna",
                object: { disposition: "summarize", summary: "Late summary." },
                ...(tokenUsage ? { tokenUsage } : {}),
              });
            } else {
              resolveLate({
                status: "failed",
                reason: "codex_helper_turn_cancelled",
                ...(tokenUsage ? { tokenUsage } : {}),
              });
            }
            await vi.advanceTimersByTimeAsync(0);
          }

          // Invariant 1: At most one warning per call.
          expect(tokenMiserLogMock.warn.mock.calls.length).toBeLessThanOrEqual(1);

          // Invariant 2: Exact warning semantics.
          const warnMessages = tokenMiserLogMock.warn.mock.calls.map(([msg]) => String(msg));
          if (scenario === "lifetime_aborted_before" || scenario === "lifetime_aborted_during") {
            expect(warnMessages).toEqual([]);
          } else if (scenario === "rejects") {
            // A thrown error before timeout MUST NOT log a timeout warning.
            expect(warnMessages.every((m) => !m.includes("timed out"))).toBe(true);
          } else if (scenario === "timeout_then_failed" || scenario === "timeout_then_ok") {
            expect(warnMessages).toEqual([
              "Token Miser automatic helper timed out; falling back to digest",
            ]);
          }

          // Invariant 3: Never pass_through over provider cap.
          if (exceedsCap && decision) {
            expect(decision.action).not.toBe("pass_through");
          }

          // Invariant 4: Usage conservation when generate was invoked and returned tokenUsage.
          if (hasTokenUsage && scenario !== "rejects" && scenario !== "lifetime_aborted_before") {
            const handedOff = Boolean(decision?.helperUsage && decision?.recordStandaloneUsage);
            if (handedOff) {
              expect(onUsage).toHaveBeenCalledTimes(0);
            } else {
              expect(onUsage).toHaveBeenCalledTimes(1);
            }
          }

          // Invariant 5: Zero pending timers leaked by withDeadline.
          expect(vi.getTimerCount()).toBe(0);
          vi.useRealTimers();
        },
      ),
      { numRuns: 40 },
    );
  });

  it("logs failure instead of timeout when generateStructuredObject throws before deadline (shrunk counterexample)", async () => {
    const codex = {
      generateStructuredObject: vi.fn<NonNullable<BackendClient["generateStructuredObject"]>>(
        async () => {
          throw new Error("transport_closed");
        },
      ),
    };
    const settings = {
      resolveTokenMiserGate: () => "none" as const,
      resolveTokenMiserSummarizer: () => "helper" as const,
      resolveDecisionModelSettings: () => ({
        model: "off" as const,
        local: { model: "clef", endpoint: "http://localhost:8040" },
        jev: { model: "jev" },
      }),
      resolveDecisionApiKey: async () => undefined,
      resolveHelperModelSettings: () => ({ defaultModel: "gpt-6-luna", helpers: {} }),
    };
    const helper = boundedCommandHelper(settings, codex, undefined, {
      origin: "acp:antigravity",
      threadId: "t-err",
      claude: {},
    });
    const decision = await helper!.evaluateAutomatic!(
      { ...baseEvidence, bytes: 8_000, providerCapBytes: 10_240 },
      new AbortController().signal,
    );
    expect(decision).toEqual({ action: "digest" });
    expect(tokenMiserLogMock.warn).toHaveBeenCalledTimes(1);
    expect(tokenMiserLogMock.warn.mock.calls[0]![0]).toBe("Token Miser automatic helper did not complete");
  });
});

describe("claudeTokenMiserHooks PostToolUse properties and filenames[] scaling", () => {
  it("handles arbitrary malformed or mixed Grep/Glob tool_response payloads safely without double-reducing", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("Grep", "Glob"),
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.integer(),
          fc.string(),
          fc.array(fc.string(), { maxLength: 5 }),
          fc.record({
            content: fc.option(fc.oneof(fc.string(), fc.integer()), { nil: undefined }),
            filenames: fc.option(
              fc.oneof(fc.integer(), fc.array(fc.oneof(fc.string(), fc.integer(), fc.constant(null)), { maxLength: 10 })),
              { nil: undefined },
            ),
            numFiles: fc.integer({ min: 0, max: 100 }),
          }),
        ),
        fc.boolean(),
        fc.boolean(),
        async (toolName, response, reducesFirst, throwsError) => {
          let calls = 0;
          const hooks = claudeTokenMiserHooks({
            prepareBashCommand: async () => undefined,
            confirmBashCompletion: async () => {},
            reducePostToolUseOutput: async ({ output }) => {
              calls += 1;
              if (throwsError) throw new Error("boom");
              if (calls === 1 && !reducesFirst) return undefined;
              return output.length > 0 ? `[reduced:${output.length}]` : undefined;
            },
          });
          const postHook = hooks.PostToolUse![0]!.hooks[0]!;
          const result = await postHook(
            {
              hook_event_name: "PostToolUse",
              tool_name: toolName,
              tool_use_id: "tu-1",
              tool_input: { pattern: "*.ts" },
              tool_response: response,
            } as never,
            "tu-1",
            { signal: new AbortController().signal },
          );
          expect(result).toBeDefined();
          if (reducesFirst && !throwsError && typeof response === "object" && response !== null && !Array.isArray(response)) {
            const rec = response as { content?: unknown };
            if (typeof rec.content === "string" && rec.content.length > 0) {
              // Content was reduced on call 1 -> must NOT call reducePostToolUseOutput a second time.
              expect(calls).toBe(1);
            }
          }
        },
      ),
      { numRuns: 40 },
    );
  });

  it("reduces large Glob/Grep filenames[] with bounded output size and linear work across n, 2n, 4n", () => {
    const digestBytes: number[] = [];
    for (const n of [500, 1_000, 2_000]) {
      const filenames = Array.from({ length: n }, (_, i) => `apps/desktop/src/main/module-${i % 20}/file-${i}.ts`);
      const joined = filenames.join("\n");
      const digest = buildDeterministicCommandDigest({
        command: "Glob \"**/*.ts\"",
        output: joined,
        originalBytes: Buffer.byteLength(joined, "utf8"),
        handle: `o-${n}`,
        providerCapBytes: 30_720,
      });
      expect(digest).toBeDefined();
      expect(digest!.totalLines).toBe(n);
      expect(digest!.replacementBytes).toBeLessThan(8_000);
      digestBytes.push(digest!.replacementBytes);
    }
    // Digest size must remain O(1) bounded regardless of 4x input growth.
    expect(digestBytes[2]!).toBeLessThanOrEqual(digestBytes[0]! * 1.5);
  });
});
