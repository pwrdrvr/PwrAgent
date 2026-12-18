import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { extractThreadReplayFromReadResult } from "../codex-app-server/client";

const prPrompt =
  "Review the complete pull request diff at the following immutable commits.\n"
  + "Pull request: https://github.com/pwrdrvr/PwrAgent/pull/5081; base branch: main; head branch: feat/test.\n"
  + "Report findings against the pinned head's file paths and line numbers.";

const BASE_TS_MS = 1_796_495_000_000;

function buildSplitTurnPayload(params: {
  priorTurns: number;
  innerCommandCount: number;
  innerStatus: "inProgress" | "in_progress";
  outerFirst: boolean;
  outerSelfRoot: boolean;
  includePrompt: boolean;
}) {
  const outerTurnId = "turn-review-outer";
  const innerTurnId = "turn-review-inner";
  const prior = Array.from({ length: params.priorTurns }, (_, index) => ({
    id: `turn-prior-${index}`,
    status: "completed",
    startedAt: BASE_TS_MS + index * 100,
    completedAt: BASE_TS_MS + 50 + index * 100,
    items: [
      {
        type: "userMessage",
        id: `prior-user-${index}`,
        content: [{ type: "text", text: `Prompt ${index}` }],
      },
      {
        type: "agentMessage",
        id: `prior-assistant-${index}`,
        text: `Answer ${index}`,
        phase: "final",
      },
    ],
  }));

  const innerItems: Record<string, unknown>[] = [];
  if (params.includePrompt) {
    innerItems.push({
      type: "userMessage",
      id: "inner-prompt",
      content: [{ type: "text", text: prPrompt }],
    });
  }
  for (let i = 0; i < params.innerCommandCount; i += 1) {
    innerItems.push({
      type: "commandExecution",
      id: `inner-cmd-${i}`,
      command: `rg pattern_${i}`,
      status: "completed",
    });
  }

  const innerTurn = {
    id: innerTurnId,
    rootTurnId: outerTurnId,
    status: params.innerStatus,
    items: innerItems,
  };
  const outerTurn = {
    id: outerTurnId,
    ...(params.outerSelfRoot ? { rootTurnId: outerTurnId } : {}),
    status: "completed",
    startedAt: BASE_TS_MS + 5_000,
    completedAt: BASE_TS_MS + 9_000,
    durationMs: 4_000,
    items: [
      {
        type: "enteredReviewMode",
        id: "review-entered",
        review: "Review https://github.com/pwrdrvr/PwrAgent/pull/5081",
      },
      {
        type: "exitedReviewMode",
        id: "review-exited",
        review: "Patch looks good.",
      },
    ],
  };

  return {
    thread: {
      id: "thread-1",
      turns: params.outerFirst
        ? [...prior, outerTurn, innerTurn]
        : [...prior, innerTurn, outerTurn],
    },
  };
}

describe("Codex split-turn native review replay", () => {
  it("places inner review work between enteredReviewMode and exitedReviewMode and settles its turn status", () => {
    const replay = extractThreadReplayFromReadResult(
      buildSplitTurnPayload({
        priorTurns: 1,
        innerCommandCount: 2,
        innerStatus: "inProgress",
        outerFirst: false,
        outerSelfRoot: true,
        includePrompt: true,
      }),
    );

    const ids = replay.entries.map((entry) => entry.id);
    const enteredIdx = ids.indexOf("review-entered");
    const exitedIdx = ids.indexOf("review-exited");
    const innerIndices = replay.entries
      .map((entry, idx) => (entry.turn?.id === "turn-review-inner" ? idx : -1))
      .filter((idx) => idx !== -1);

    expect(ids).not.toContain("inner-prompt");
    expect(enteredIdx).toBeGreaterThanOrEqual(0);
    expect(exitedIdx).toBeGreaterThan(enteredIdx);
    expect(innerIndices.length).toBeGreaterThan(0);
    for (const idx of innerIndices) {
      expect(idx).toBeGreaterThan(enteredIdx);
      expect(idx).toBeLessThan(exitedIdx);
      expect(replay.entries[idx]?.turn).toMatchObject({
        id: "turn-review-inner",
        rootTurnId: "turn-review-outer",
        status: "completed",
        completedAt: BASE_TS_MS + 9_000,
        durationMs: 4_000,
      });
    }
  });

  it("preserves review boundary ordering and suppresses generated prompts for any split-turn shape", () => {
    fc.assert(
      fc.property(
        fc.record({
          priorTurns: fc.integer({ min: 0, max: 3 }),
          innerCommandCount: fc.integer({ min: 1, max: 4 }),
          innerStatus: fc.constantFrom("inProgress" as const, "in_progress" as const),
          outerFirst: fc.boolean(),
          outerSelfRoot: fc.boolean(),
          includePrompt: fc.boolean(),
        }),
        (scenario) => {
          const replay = extractThreadReplayFromReadResult(buildSplitTurnPayload(scenario));
          const ids = replay.entries.map((entry) => entry.id);
          const enteredIdx = ids.indexOf("review-entered");
          const exitedIdx = ids.indexOf("review-exited");

          expect(ids).not.toContain("inner-prompt");
          expect(replay.messages.map((message) => message.id)).not.toContain("inner-prompt");
          expect(enteredIdx).toBeGreaterThanOrEqual(0);
          expect(exitedIdx).toBeGreaterThan(enteredIdx);

          const innerEntries = replay.entries
            .map((entry, idx) => ({ entry, idx }))
            .filter(({ entry }) => entry.turn?.id === "turn-review-inner");
          expect(innerEntries.length).toBeGreaterThan(0);
          for (const { entry, idx } of innerEntries) {
            expect(idx).toBeGreaterThan(enteredIdx);
            expect(idx).toBeLessThan(exitedIdx);
            expect(entry.turn?.status).toBe("completed");
            expect(entry.turn?.rootTurnId).toBe("turn-review-outer");
          }
        },
      ),
    );
  });
});
