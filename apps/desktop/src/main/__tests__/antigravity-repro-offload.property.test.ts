import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_REPRO_OFFLOAD_GUIDANCE,
  AntigravityReproOffloadTracker,
  isEphemeralScratchScriptPath,
  isHighCostAntigravityParentModel,
} from "../token-miser/antigravity-repro-offload";

const pathSegmentArb = fc.stringMatching(/^[a-z0-9][a-z0-9_-]{0,14}$/);
const scriptExtArb = fc.constantFrom(".mjs", ".mts", ".js", ".ts", ".cjs", ".py", ".sh");
const nonScriptExtArb = fc.constantFrom(".md", ".txt", ".json", ".csv", ".log", ".png", ".yaml");

describe("Antigravity repro-offload model and path rules (properties)", () => {
  it("never triggers on lightweight/mid-tier models or low/medium reasoning effort", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "gemini-3.8-flash",
          "gemini-3.5-flash-lite",
          "gemini-4-hydrogen",
          "gemini-4-hydrogen-tiered-high",
          "gpt-oss-120b-medium",
          "gpt-6-luna",
          "claude-haiku-4-5",
          "auto",
        ),
        fc.constantFrom("low", "medium", "high", "xhigh", undefined),
        (model, reasoningEffort) => {
          expect(
            isHighCostAntigravityParentModel({ model, reasoningEffort }),
          ).toBe(false);
        },
      ),
    );
  });

  it("triggers only on high/xhigh effort for non-lightweight frontier models", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "gemini-4-neon",
          "gemini-4-carbon",
          "gemini-4-argon",
          "claude-opus-5-5",
        ),
        fc.constantFrom("low", "medium", "high", "xhigh"),
        fc.boolean(),
        (baseModel, effort, embedInName) => {
          const expected = effort === "high" || effort === "xhigh";
          const result = embedInName
            ? isHighCostAntigravityParentModel({ payloadModelName: `${baseModel}-${effort}` })
            : isHighCostAntigravityParentModel({ model: baseModel, reasoningEffort: effort });
          expect(result).toBe(expected);
        },
      ),
    );
  });

  it("matches only script files strictly contained in artifactDirectoryPath/scratch", () => {
    fc.assert(
      fc.property(
        pathSegmentArb,
        pathSegmentArb,
        scriptExtArb,
        nonScriptExtArb,
        (convId, fileStem, scriptExt, nonScriptExt) => {
          const artifactDir = `/Users/tester/.gemini/antigravity-cli/brain/${convId}`;
          const insideScript = `${artifactDir}/scratch/${fileStem}${scriptExt}`;
          const nestedScript = `${artifactDir}/scratch/sub/${fileStem}${scriptExt}`;
          const insideNote = `${artifactDir}/scratch/${fileStem}${nonScriptExt}`;
          const escapedTraversal = `${artifactDir}/scratch/../${fileStem}${scriptExt}`;
          const repoFile = `/Users/tester/repo/apps/desktop/src/${fileStem}${scriptExt}`;
          const repoScratchFile = `/Users/tester/repo/scratch/${fileStem}${scriptExt}`;

          expect(isEphemeralScratchScriptPath(insideScript, artifactDir)).toBe(true);
          expect(isEphemeralScratchScriptPath(nestedScript, artifactDir)).toBe(true);
          expect(isEphemeralScratchScriptPath(insideNote, artifactDir)).toBe(false);
          expect(isEphemeralScratchScriptPath(escapedTraversal, artifactDir)).toBe(false);
          expect(isEphemeralScratchScriptPath(repoFile, artifactDir)).toBe(false);
          expect(isEphemeralScratchScriptPath(repoScratchFile, artifactDir)).toBe(false);
        },
      ),
    );
  });

  it("falls back to canonical .gemini/*/brain/*/scratch/* when artifactDirectoryPath is omitted", () => {
    fc.assert(
      fc.property(
        pathSegmentArb,
        pathSegmentArb,
        scriptExtArb,
        (convId, fileStem, scriptExt) => {
          const brainScratch = `/Users/tester/.gemini/antigravity-cli/brain/${convId}/scratch/${fileStem}${scriptExt}`;
          const repoScratch = `/Users/tester/repo/scratch/${fileStem}${scriptExt}`;
          const escapedBrain = `/Users/tester/.gemini/antigravity-cli/brain/${convId}/scratch/../${fileStem}${scriptExt}`;

          expect(isEphemeralScratchScriptPath(brainScratch)).toBe(true);
          expect(isEphemeralScratchScriptPath(repoScratch)).toBe(false);
          expect(isEphemeralScratchScriptPath(escapedBrain)).toBe(false);
        },
      ),
    );
  });
});

describe("AntigravityReproOffloadTracker state machine (model & bounds)", () => {
  it("injects at most once per conversation, denies 2nd+ scratch script write per turn, resets across turns, and enforces memory cap", () => {
    const capacity = 8;
    const convIds = Array.from({ length: 14 }, (_, i) => `conv-${i}`);
    const turnIds = ["turn-1", "turn-2", "turn-3"];

    type Op =
      | { kind: "preInvocation"; convId: string; invocationNum: number | undefined }
      | { kind: "writeScratch"; convId: string; turnId: string; ext: ".mjs" | ".mts" }
      | { kind: "writeRepo"; convId: string; turnId: string };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant("preInvocation" as const),
        convId: fc.constantFrom(...convIds),
        invocationNum: fc.constantFrom(undefined, 0, 1, 2, 10, 19),
      }),
      fc.record({
        kind: fc.constant("writeScratch" as const),
        convId: fc.constantFrom(...convIds),
        turnId: fc.constantFrom(...turnIds),
        ext: fc.constantFrom(".mjs" as const, ".mts" as const),
      }),
      fc.record({
        kind: fc.constant("writeRepo" as const),
        convId: fc.constantFrom(...convIds),
        turnId: fc.constantFrom(...turnIds),
      }),
    );

    fc.assert(
      fc.property(
        fc.array(opArb, { minLength: 20, maxLength: 60, size: "max" }),
        (ops) => {
          const tracker = new AntigravityReproOffloadTracker({
            maxTrackedConversations: capacity,
            maxScratchWritesPerTurn: 1,
          });
          // Reference model mirrors exact bounded FIFO eviction and per-turn counting.
          const injected = new Set<string>();
          const scratchCounts = new Map<string, { turnId: string; count: number }>();

          for (const op of ops) {
            const artifactDir = `/Users/tester/.gemini/antigravity-cli/brain/${op.convId}`;
            if (op.kind === "preInvocation") {
              const out = tracker.evaluatePreInvocation({
                conversationId: op.convId,
                invocationNum: op.invocationNum,
                parentModel: "gemini-4-neon",
                reasoningEffort: "high",
              });
              const eligibleNum = op.invocationNum === undefined || op.invocationNum <= 1;
              const shouldInject = eligibleNum && !injected.has(op.convId);
              if (shouldInject) {
                if (injected.size >= capacity) {
                  const oldest = injected.values().next().value;
                  if (oldest !== undefined) injected.delete(oldest);
                }
                injected.add(op.convId);
                expect(out.injectSteps).toHaveLength(1);
                expect(out.injectSteps?.[0]?.systemMessage.systemMessage).toBe(
                  ANTIGRAVITY_REPRO_OFFLOAD_GUIDANCE,
                );
              } else {
                expect(out).toEqual({});
              }
            } else if (op.kind === "writeScratch") {
              const out = tracker.evaluateWriteFilePreToolUse({
                conversationId: op.convId,
                turnId: op.turnId,
                targetPath: `${artifactDir}/scratch/repro-race${op.ext}`,
                artifactDirectoryPath: artifactDir,
                parentModel: "gemini-4-neon",
                reasoningEffort: "high",
              });
              const existing = scratchCounts.get(op.convId);
              let nextCount = 1;
              if (existing) {
                scratchCounts.delete(op.convId);
                nextCount = existing.turnId === op.turnId ? existing.count + 1 : 1;
              } else if (scratchCounts.size >= capacity) {
                const oldest = scratchCounts.keys().next().value;
                if (oldest !== undefined) scratchCounts.delete(oldest);
              }
              scratchCounts.set(op.convId, { turnId: op.turnId, count: nextCount });
              if (nextCount === 1) {
                expect(out).toEqual({ decision: "ask" });
              } else {
                expect(out.decision).toBe("deny");
                if (out.decision === "deny") {
                  expect(out.reason).toContain('Model: "flash"');
                }
              }
            } else {
              const out = tracker.evaluateWriteFilePreToolUse({
                conversationId: op.convId,
                turnId: op.turnId,
                targetPath: "/Users/tester/repo/apps/desktop/src/index.ts",
                artifactDirectoryPath: artifactDir,
                parentModel: "gemini-4-neon",
                reasoningEffort: "high",
              });
              expect(out).toEqual({ decision: "ask" });
            }

            expect(tracker.trackedInjectionCount).toBeLessThanOrEqual(capacity);
            expect(tracker.trackedScratchConversationCount).toBeLessThanOrEqual(capacity);
          }
        },
      ),
    );
  });

  it("reproduces the 9678ed6a .mjs -> .mts rename pattern by blocking write #2 in the same turn", () => {
    const tracker = new AntigravityReproOffloadTracker();
    const artifactDir = "/Users/tester/.gemini/antigravity-cli/brain/9678ed6a";
    const first = tracker.evaluateWriteFilePreToolUse({
      conversationId: "9678ed6a",
      turnId: "turn-1",
      targetPath: `${artifactDir}/scratch/repro-race.mjs`,
      artifactDirectoryPath: artifactDir,
      parentModel: "gemini-4-neon",
      reasoningEffort: "high",
    });
    const second = tracker.evaluateWriteFilePreToolUse({
      conversationId: "9678ed6a",
      turnId: "turn-1",
      targetPath: `${artifactDir}/scratch/repro-race.mts`,
      artifactDirectoryPath: artifactDir,
      parentModel: "gemini-4-neon",
      reasoningEffort: "high",
    });
    expect(first).toEqual({ decision: "ask" });
    expect(second.decision).toBe("deny");
  });
});
