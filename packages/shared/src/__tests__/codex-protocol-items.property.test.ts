import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  applyCodexReasoningDelta,
  buildCodexImageGenerationDetail,
  buildCodexReasoningEntry,
  buildCodexSleepDetail,
  cancelCodexSleepDetail,
  CODEX_SLEEP_CANCELLED_LABEL,
  hasReasoningEntryText,
  type CodexReasoningDeltaNotification,
} from "../codex-protocol-items";
import type {
  AppServerThreadReasoningEntry,
} from "../contracts/normalized-app-server";

// The duration a sleep row shows, read from its in-progress label.
function compactDuration(durationMs: number): string {
  return buildCodexSleepDetail({ id: "sleep", durationMs }, { notificationMethod: "item/started" })
    .label.replace(/^Sleeping for /, "");
}

describe("codex-protocol-items properties", () => {
  it("keeps live streaming reasoning deltas in exact parity with completed replay items", () => {
    const deltaOpArb = fc.oneof(
      fc.record({
        method: fc.constant("item/reasoning/summaryPartAdded" as const),
        params: fc.record({
          itemId: fc.constant("reason-1"),
          summaryIndex: fc.integer({ min: 0, max: 4 }),
        }),
      }),
      fc.record({
        method: fc.constant("item/reasoning/summaryTextDelta" as const),
        params: fc.record({
          itemId: fc.constant("reason-1"),
          summaryIndex: fc.integer({ min: 0, max: 4 }),
          delta: fc.string({ maxLength: 24 }),
        }),
      }),
      fc.record({
        method: fc.constant("item/reasoning/textDelta" as const),
        params: fc.record({
          itemId: fc.constant("reason-1"),
          contentIndex: fc.integer({ min: 0, max: 4 }),
          delta: fc.string({ maxLength: 24 }),
        }),
      }),
    );

    fc.assert(
      fc.property(
        fc.array(deltaOpArb, { minLength: 1, maxLength: 24 }),
        (deltas: CodexReasoningDeltaNotification[]) => {
          // Stream live deltas from an initial item/started state.
          let streamed: AppServerThreadReasoningEntry | undefined = buildCodexReasoningEntry(
            { id: "reason-1", summary: [], content: [] },
            { createdAt: 1_000, status: "in_progress" },
          );
          const oracleSummary: string[] = [];
          const oracleContent: string[] = [];

          for (const notification of deltas) {
            streamed = applyCodexReasoningDelta(streamed, notification, { now: 1_200 });
            if (notification.method === "item/reasoning/summaryPartAdded") {
              while (oracleSummary.length <= notification.params.summaryIndex) {
                oracleSummary.push("");
              }
            } else if (notification.method === "item/reasoning/summaryTextDelta") {
              while (oracleSummary.length <= notification.params.summaryIndex) {
                oracleSummary.push("");
              }
              oracleSummary[notification.params.summaryIndex] += notification.params.delta;
            } else {
              while (oracleContent.length <= notification.params.contentIndex) {
                oracleContent.push("");
              }
              oracleContent[notification.params.contentIndex] += notification.params.delta;
            }
          }

          expect(streamed?.summary).toEqual(oracleSummary);
          expect(streamed?.content).toEqual(oracleContent);

          // Replay builds the same summary/content from the completed wire item.
          const replayed = buildCodexReasoningEntry(
            {
              id: "reason-1",
              summary: oracleSummary,
              content: oracleContent,
              durationMs: 450,
            },
            { createdAt: 1_000, status: "completed" },
          );
          expect(replayed?.summary).toEqual(streamed?.summary);
          expect(replayed?.content).toEqual(streamed?.content);
          expect(hasReasoningEntryText(replayed!)).toBe(hasReasoningEntryText(streamed!));

          // Finalizing the live entry with an empty completed payload preserves streamed text.
          const completedFromEmpty = buildCodexReasoningEntry(
            { id: "reason-1", summary: [], content: [] },
            { completedAt: 1_450, status: "completed", existing: streamed },
          );
          expect(completedFromEmpty?.summary).toEqual(oracleSummary);
          expect(completedFromEmpty?.content).toEqual(oracleContent);
          expect(completedFromEmpty?.durationMs).toBe(450);
        },
      ),
    );
  });

  it("omits a blank revised prompt on a failed generation in live events and replay", () => {
    const item = {
      status: "generating", revisedPrompt: "   ", failure: { type: "usageLimitExceeded", limitId: undefined },
    };
    const replay = buildCodexImageGenerationDetail(item);
    expect(replay.imageGeneration).not.toHaveProperty("revisedPrompt");
    expect(replay.status).toBe("failed");
    expect(replay.images).toBeUndefined();
    for (const notificationMethod of ["item/started", "item/completed"] as const) {
      expect(buildCodexImageGenerationDetail(item, { notificationMethod })).toEqual(replay);
    }
  });

  it("normalizes imageGeneration metadata and previews identically across live and replay", () => {
    const statusArb = fc.constantFrom(
      "generating",
      "in_progress",
      "partial_image",
      "completed",
      "failed",
      "cancelled",
    );
    const failureArb = fc.oneof(
      fc.constant(undefined),
      fc.record({
        type: fc.constant("usageLimitExceeded"),
        limitId: fc.option(fc.stringMatching(/^[a-z_]{3,12}$/), { nil: undefined }),
      }),
      fc.record({
        type: fc.constant("error"),
        message: fc.stringMatching(/^[A-Za-z0-9 ._-]{3,40}$/),
      }),
    );

    fc.assert(
      fc.property(
        statusArb,
        fc.option(fc.stringMatching(/^[A-Za-z0-9 ,._-]{3,50}$/), { nil: undefined }),
        fc.option(fc.stringMatching(/^\/tmp\/[a-z0-9_-]{3,16}\.png$/), { nil: undefined }),
        fc.option(fc.boolean(), { nil: undefined }),
        failureArb,
        fc.boolean(),
        (rawStatus, revisedPrompt, savedPath, transparentBackground, failure, includeBase64) => {
          const item: Record<string, unknown> = {
            id: "img-1",
            status: rawStatus,
            ...(revisedPrompt ? { revisedPrompt } : {}),
            ...(savedPath ? { savedPath } : {}),
            ...(transparentBackground !== undefined ? { transparentBackground } : {}),
            ...(failure ? { failure } : {}),
            ...(includeBase64 ? { result: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" } : {}),
          };

          const detail = buildCodexImageGenerationDetail(item);
          expect(detail.id).toBe("img-1");
          expect(detail.imageGeneration?.revisedPrompt).toBe(revisedPrompt?.trim() || undefined);
          expect(buildCodexImageGenerationDetail(item, { notificationMethod: "item/completed" })).toEqual(detail);
          expect(detail.imageGeneration?.savedPath).toBe(savedPath);
          expect(detail.imageGeneration?.transparentBackground).toBe(transparentBackground);

          if (failure) {
            expect(detail.status).toBe("failed");
            expect(detail.imageGeneration?.failureMessage).toBeTruthy();
          } else if (rawStatus === "generating" || rawStatus === "in_progress" || rawStatus === "partial_image") {
            expect(detail.status).toBe("in_progress");
          } else if (rawStatus === "failed") {
            expect(detail.status).toBe("failed");
          } else if (rawStatus === "cancelled") {
            expect(detail.status).toBe("cancelled");
          } else {
            expect(detail.status).toBe("completed");
          }

          if (includeBase64) {
            expect(detail.images?.[0]?.url).toMatch(/^data:image\/png;base64,/);
          } else if (savedPath) {
            expect(detail.images?.[0]?.url).toMatch(/^file:\/\//);
          } else {
            expect(detail.images).toBeUndefined();
          }
        },
      ),
    );
  });

  it("formats sleep items cleanly for both live started and completed notifications", () => {
    // Codex completes a sleep early when new input arrives, then may complete
    // the turn too, so item/completed proves only that the sleep ended.
    fc.assert(
      fc.property(
        fc.option(fc.integer({ min: 0, max: 3_600_000 }), { nil: undefined }),
        fc.constantFrom<"item/started" | "item/completed">("item/started", "item/completed"),
        (durationMs, method) => {
          const detail = buildCodexSleepDetail(
            {
              id: "sleep-1",
              ...(durationMs !== undefined ? { durationMs } : {}),
            },
            { notificationMethod: method },
          );
          const duration = durationMs !== undefined ? compactDuration(durationMs) : undefined;
          expect(detail.id).toBe("sleep-1");
          expect(detail.status).toBe(method === "item/started" ? "in_progress" : "completed");
          expect(detail.label).toBe(
            method === "item/started"
              ? (duration ? `Sleeping for ${duration}` : "Sleeping")
              : (duration ? `Sleep ended · ${duration} requested` : "Sleep ended"),
          );
          expect(detail.label).not.toMatch(/slept/i);
          // The marker carries what the agent asked for, never a measurement.
          expect(detail.sleep).toEqual(durationMs !== undefined ? { requestedDurationMs: durationMs } : {});
          // Cut short, it claims no duration at all.
          expect(cancelCodexSleepDetail(detail)).toEqual({
            ...detail,
            label: CODEX_SLEEP_CANCELLED_LABEL,
            status: "cancelled",
          });
        },
      ),
      { numRuns: 5, examples: [[43_200_000, "item/started"], [2_500, "item/completed"], [undefined, "item/completed"]] },
    );
  });

  it("records only the requested duration for a replayed sleep", () => {
    // Replay has no item lifecycle, and neither a completed item nor a
    // completed turn proves how long the sleep ran: new input can end it
    // early and the turn still completes. The row says what was asked for and
    // is marked as replayed, so live evidence outranks it.
    fc.assert(
      fc.property(
        fc.option(fc.integer({ min: 0, max: 3_600_000 }), { nil: undefined }),
        (durationMs) => {
          const item = { id: "sleep-1", ...(durationMs !== undefined ? { durationMs } : {}) };
          const detail = buildCodexSleepDetail(item);
          expect(detail).toEqual({
            id: "sleep-1",
            kind: "command",
            label: durationMs !== undefined ? `Sleep requested for ${compactDuration(durationMs)}` : "Sleep requested",
            status: "completed",
            sleep: { ...(durationMs !== undefined ? { requestedDurationMs: durationMs } : {}), replayed: true },
          });
          expect(detail.label).not.toMatch(/sleeping|slept/i);
        },
      ),
      { numRuns: 5, examples: [[2_500], [300_000], [undefined]] },
    );
  });

  it("ignores non-finite or excessive reasoning indices, late deltas after completion, and preserves identity on no-op deltas", () => {
    const started = applyCodexReasoningDelta(
      undefined,
      {
        method: "item/reasoning/summaryTextDelta",
        params: { itemId: "rsn-guard", summaryIndex: 0, delta: "Initial plan" },
      },
      { now: 1000 },
    );

    // Non-finite or huge indices must not OOM or attach a "NaN" array property.
    const nanDelta = applyCodexReasoningDelta(
      started,
      {
        method: "item/reasoning/summaryTextDelta",
        params: { itemId: "rsn-guard", summaryIndex: Number.NaN, delta: "bad" },
      },
      { now: 1001 },
    );
    expect(nanDelta).toBe(started);
    expect("NaN" in nanDelta.summary).toBe(false);

    const hugeDelta = applyCodexReasoningDelta(
      started,
      {
        method: "item/reasoning/textDelta",
        params: { itemId: "rsn-guard", contentIndex: 1_000_000, delta: "huge" },
      },
      { now: 1002 },
    );
    expect(hugeDelta).toBe(started);
    expect(hugeDelta.content).toHaveLength(0);

    // No-op empty delta on an existing index preserves object identity.
    const emptyDelta = applyCodexReasoningDelta(
      started,
      {
        method: "item/reasoning/summaryTextDelta",
        params: { itemId: "rsn-guard", summaryIndex: 0, delta: "" },
      },
      { now: 1003 },
    );
    expect(emptyDelta).toBe(started);

    // Late delta arriving after item completion must not mutate finalized reasoning text.
    const completed = buildCodexReasoningEntry(
      { id: "rsn-guard", summary: ["Final plan"], content: ["Final detail"] },
      { createdAt: 1000, completedAt: 1500, status: "completed", existing: started },
    )!;
    const lateDelta = applyCodexReasoningDelta(
      completed,
      {
        method: "item/reasoning/summaryTextDelta",
        params: { itemId: "rsn-guard", summaryIndex: 0, delta: " stale tail" },
      },
      { now: 1600 },
    );
    expect(lateDelta).toBe(completed);
    expect(lateDelta.summary).toEqual(["Final plan"]);
  });

  it("preserves deferred reasoning metadata on late deltas and empty item/completed echoes", () => {
    const nonEmptyLineArb = fc.stringMatching(/^[A-Za-z0-9 .,:/_-]{1,32}$/);
    const deferredEntryArb: fc.Arbitrary<AppServerThreadReasoningEntry> = fc.record({
      type: fc.constant("reasoning" as const),
      id: fc.constant("reason-deferred"),
      createdAt: fc.constant(1_000),
      status: fc.constantFrom("completed" as const, undefined),
      summary: fc.constant([] as string[]),
      content: fc.constant([] as string[]),
      preview: fc.constant("Checking diff before editing"),
      bodyDeferred: fc.constant(true as const),
      bodyRef: fc.constant({
        backend: "codex" as const,
        threadId: "thread-1",
        turnId: "turn-1",
        entryId: "reason-deferred",
        revision: "rev-1",
      }),
      turn: fc.constant({ id: "turn-1", status: "completed" as const }),
    });
    const deltaArb: fc.Arbitrary<CodexReasoningDeltaNotification> = fc.oneof(
      fc.record({
        method: fc.constant("item/reasoning/summaryPartAdded" as const),
        params: fc.record({
          itemId: fc.constant("reason-deferred"),
          summaryIndex: fc.integer({ min: 0, max: 3 }),
        }),
      }),
      fc.record({
        method: fc.constant("item/reasoning/summaryTextDelta" as const),
        params: fc.record({
          itemId: fc.constant("reason-deferred"),
          summaryIndex: fc.integer({ min: 0, max: 3 }),
          delta: nonEmptyLineArb,
        }),
      }),
      fc.record({
        method: fc.constant("item/reasoning/textDelta" as const),
        params: fc.record({
          itemId: fc.constant("reason-deferred"),
          contentIndex: fc.integer({ min: 0, max: 3 }),
          delta: nonEmptyLineArb,
        }),
      }),
    );

    fc.assert(
      fc.property(
        deferredEntryArb,
        deltaArb,
        fc.array(nonEmptyLineArb, { minLength: 0, maxLength: 2, size: "max" }),
        (deferred, delta, incomingSummary) => {
          // Late delta onto any deferred entry (even when status is omitted) is a no-op.
          expect(applyCodexReasoningDelta(deferred, delta, { now: 2_000 })).toBe(deferred);

          // Empty or whitespace-only item/completed echoes must preserve deferred metadata so text is not lost.
          for (const emptyEcho of [
            { summary: [], content: [] },
            { summary: [""], content: [] },
            { summary: ["   \n\t "], content: ["  "] },
          ]) {
            const afterEmptyComplete = buildCodexReasoningEntry(
              { id: deferred.id, ...emptyEcho },
              { completedAt: 2_000, status: "completed", existing: deferred },
            );
            expect(afterEmptyComplete).toBeDefined();
            expect(afterEmptyComplete?.summary).toEqual([]);
            expect(afterEmptyComplete?.content).toEqual([]);
            expect(afterEmptyComplete?.bodyDeferred).toBe(true);
            expect(afterEmptyComplete?.bodyRef).toEqual(deferred.bodyRef);
            expect(afterEmptyComplete?.preview).toBe(deferred.preview);
            expect(hasReasoningEntryText(afterEmptyComplete!)).toBe(true);
          }

          // Non-whitespace item/completed replaces deferred body cleanly and clears deferral flags;
          // whitespace-only incoming arrays preserve the deferred metadata.
          const afterIncomingComplete = buildCodexReasoningEntry(
            { id: deferred.id, summary: incomingSummary, content: [] },
            { completedAt: 2_000, status: "completed", existing: deferred },
          );
          if (incomingSummary.some((part) => /\S/.test(part))) {
            expect(afterIncomingComplete?.summary).toEqual(incomingSummary);
            expect(afterIncomingComplete?.bodyDeferred).toBeUndefined();
            expect(afterIncomingComplete?.bodyRef).toBeUndefined();
          } else {
            expect(afterIncomingComplete?.summary).toEqual([]);
            expect(afterIncomingComplete?.bodyDeferred).toBe(true);
            expect(afterIncomingComplete?.bodyRef).toEqual(deferred.bodyRef);
          }
        },
      ),
      { numRuns: 50 },
    );
  });
});
