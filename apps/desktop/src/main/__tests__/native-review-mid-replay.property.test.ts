import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  AppServerThreadEntry,
  AppServerThreadMessage,
  AppServerThreadReplay,
  AppServerThreadStatus,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadSubAgentSummary } from "@pwragent/shared/contracts/navigation";
import { isOverlayOwnedTranscriptEntry } from "../app-server/overlay-transcript-entries";
import { reconcileNativeReviewReplay } from "../app-server/thread-transcript-helpers";

const PR_REVIEW_PROMPT =
  "Review the complete pull request diff at the following immutable commits.\n"
  + "Pull request: https://github.com/pwrdrvr/PwrAgent/pull/5081; base branch: main; head branch: feat/test.\n"
  + "Report findings against the pinned head's file paths and line numbers.";

describe("reconcileNativeReviewReplay properties", () => {
  it("synthesizes one start card before inner work and suppresses only unattributed generated prompts", () => {
    fc.assert(
      fc.property(
        fc.record({
          priorTurns: fc.integer({ min: 0, max: 3 }),
          innerActivityCount: fc.integer({ min: 0, max: 4 }),
          hasRootTurnIdOnReplay: fc.boolean(),
          includeGeneratedPrompt: fc.boolean(),
          includeAttributedPrompt: fc.boolean(),
          includeExistingReviewStart: fc.boolean(),
          isInline: fc.boolean(),
          isLatestPage: fc.boolean(),
          subAgentActive: fc.boolean(),
          replayThreadStatus: fc.constantFrom<AppServerThreadStatus | undefined>(
            "active",
            "idle",
            "notLoaded",
            "unknown",
            undefined,
          ),
        }),
        (scenario) => {
          const threadId = "thread-1";
          const outerTurnId = "turn-review-outer";
          const innerTurnId = "turn-review-inner";

          const entries: AppServerThreadEntry[] = [];
          const messages: AppServerThreadMessage[] = [];
          for (let i = 0; i < scenario.priorTurns; i += 1) {
            const userMsg: AppServerThreadEntry = {
              type: "message",
              id: `prior-user-${i}`,
              role: "user",
              text: `Prior prompt ${i}`,
              createdAt: 950 + i * 100,
              turn: { id: `turn-prior-${i}`, status: "completed" },
            };
            entries.push(userMsg);
            messages.push({
              id: userMsg.id,
              role: "user",
              text: userMsg.text,
              createdAt: userMsg.createdAt,
            });
            const msg: AppServerThreadEntry = {
              type: "message",
              id: `prior-${i}`,
              role: "assistant",
              text: `Prior reply ${i}`,
              createdAt: 1_000 + i * 100,
              turn: { id: `turn-prior-${i}`, status: "completed" },
            };
            entries.push(msg);
            messages.push({
              id: msg.id,
              role: "assistant",
              text: msg.text,
              createdAt: msg.createdAt,
            });
          }

          if (scenario.includeExistingReviewStart) {
            entries.push({
              type: "review",
              id: "provider-entered-review",
              review: "Review PR #5081",
              displayText: "Review PR #5081",
              createdAt: 2_000,
              turn: { id: outerTurnId, status: "in_progress", startedAt: 2_000 },
            });
          }

          const innerTurn = scenario.hasRootTurnIdOnReplay
            ? { id: innerTurnId, rootTurnId: outerTurnId, status: "in_progress" as const }
            : { id: innerTurnId, status: "in_progress" as const };

          if (scenario.includeGeneratedPrompt) {
            entries.push({
              type: "message",
              id: "inner-generated-prompt",
              role: "user",
              text: PR_REVIEW_PROMPT,
              createdAt: 2_050,
              turn: innerTurn,
            });
            messages.push({
              id: "inner-generated-prompt",
              role: "user",
              text: PR_REVIEW_PROMPT,
              createdAt: 2_050,
            });
          }

          if (scenario.includeAttributedPrompt) {
            entries.push({
              type: "message",
              id: "inner-origin-prompt",
              role: "user",
              text: PR_REVIEW_PROMPT,
              createdAt: 2_060,
              origin: { kind: "agent", sourceThread: { backend: "codex", threadId: "other" } },
              turn: innerTurn,
            });
            messages.push({
              id: "inner-origin-prompt",
              role: "user",
              text: PR_REVIEW_PROMPT,
              createdAt: 2_060,
              origin: { kind: "agent", sourceThread: { backend: "codex", threadId: "other" } },
            });
          }

          for (let i = 0; i < scenario.innerActivityCount; i += 1) {
            entries.push({
              type: "activity",
              id: `inner-act-${i}`,
              summary: `Ran command ${i}`,
              details: [],
              turn: innerTurn,
            });
          }

          const subAgent: ThreadSubAgentSummary = {
            monitorId: `review:${outerTurnId}`,
            task: "Review https://github.com/pwrdrvr/PwrAgent/pull/5081 at b058aa1680",
            status: scenario.subAgentActive ? "running" : "success",
            createdAt: 2_000,
            updatedAt: 2_000,
            backend: "codex",
            preferredModel: "gpt-5.4",
            preferredReasoningEffort: "xhigh",
            monitorThreadId: scenario.isInline ? threadId : "child-review-thread",
            monitorTurnId: outerTurnId,
          };

          const rawLastUserMessage = [...messages]
            .reverse()
            .find((message) => message.role === "user")?.text;
          const replay: AppServerThreadReplay = {
            entries,
            messages,
            ...(rawLastUserMessage !== undefined ? { lastUserMessage: rawLastUserMessage } : {}),
            pagination: { supportsPagination: true, hasPreviousPage: !scenario.isLatestPage },
            ...(scenario.replayThreadStatus !== undefined
              ? { threadStatus: scenario.replayThreadStatus }
              : {}),
          };

          const correlatedReviewTurns =
            !scenario.hasRootTurnIdOnReplay && scenario.isInline
              ? new Map([[innerTurnId, outerTurnId]])
              : undefined;

          const result = reconcileNativeReviewReplay({
            backend: "codex",
            correlatedReviewTurns,
            isLatestPage: scenario.isLatestPage,
            replay,
            subAgents: [subAgent],
            threadId,
          });

          const entryIds = result.entries.map((entry) => entry.id);
          const messageIds = result.messages.map((message) => message.id);
          const expectedLastUserMessage = [...result.messages]
            .reverse()
            .find((message) => message.role === "user")?.text;
          expect(result.lastUserMessage).toBe(expectedLastUserMessage);

          // Attributed messages are never suppressed.
          if (scenario.includeAttributedPrompt) {
            expect(entryIds).toContain("inner-origin-prompt");
            expect(messageIds).toContain("inner-origin-prompt");
          }

          // Unattributed generated prompts on inline native reviews are suppressed.
          if (scenario.includeGeneratedPrompt) {
            if (scenario.isInline) {
              expect(entryIds).not.toContain("inner-generated-prompt");
              expect(messageIds).not.toContain("inner-generated-prompt");
            } else {
              expect(entryIds).toContain("inner-generated-prompt");
              expect(messageIds).toContain("inner-generated-prompt");
            }
          }

          // Review start card synthesis rules.
          const reviewEntries = result.entries.filter(
            (entry) => entry.type === "review" && entry.turn?.id === outerTurnId,
          );
          const hasSurvivingInnerEntries =
            scenario.includeAttributedPrompt || scenario.innerActivityCount > 0;
          const shouldSynthesize =
            scenario.isInline
            && scenario.isLatestPage
            && scenario.subAgentActive
            && !scenario.includeExistingReviewStart
            && (hasSurvivingInnerEntries || scenario.replayThreadStatus === "active");

          if (shouldSynthesize) {
            expect(reviewEntries).toHaveLength(1);
            const synthesized = reviewEntries[0]!;
            expect(synthesized.id).toBe(`native-review:${outerTurnId}:started`);
            expect(isOverlayOwnedTranscriptEntry(synthesized)).toBe(true);

            const reviewIdx = result.entries.indexOf(synthesized);
            const firstInnerIdx = result.entries.findIndex(
              (entry) => entry.turn?.id === innerTurnId,
            );
            if (firstInnerIdx !== -1) {
              expect(reviewIdx).toBeLessThan(firstInnerIdx);
            }
            const lastPriorIdx = result.entries.reduce(
              (last, entry, idx) => (entry.id.startsWith("prior-") ? idx : last),
              -1,
            );
            expect(reviewIdx).toBeGreaterThan(lastPriorIdx);
          } else if (scenario.includeExistingReviewStart) {
            expect(reviewEntries).toHaveLength(1);
            expect(reviewEntries[0]!.id).toBe("provider-entered-review");
          } else {
            expect(reviewEntries).toHaveLength(0);
          }
        },
      ),
    );
  });
});
