import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  applyCodexReasoningDelta,
  buildCodexReasoningEntry,
  hasInlineReasoningBodyText,
  hasReasoningEntryText,
  type CodexReasoningDeltaNotification,
} from "@pwragent/shared/codex-protocol-items";
import type {
  AppServerNotification,
  AppServerThreadEntry,
  AppServerThreadReasoningEntry,
  AppServerThreadReplay,
} from "@pwragent/shared/contracts/normalized-app-server";
import { projectThreadDisplay } from "../app-server/thread-display";
import {
  CLAUDE_REDACTED_THINKING_SUMMARY,
  ClaudeTurnReasoningTracker,
  claudeReasoningEntryId,
  type ClaudeReasoningMutation,
} from "../claude/claude-reasoning";
import { ClaudeTranscriptHistory, type ClaudeHistoryLine } from "../claude/claude-transcript-history";

/**
 * Rules for Claude Code reasoning projection (PWR-249):
 * 1. Live/replay parity: feeding Claude's emitted `item/started`,
 *    `item/reasoning/textDelta`, and `item/completed` notifications into the
 *    shared reasoning reducers produces the exact same ordered list of settled
 *    reasoning entries (id, summary, content, status) as the persisted turn
 *    history, across streamed, combined-assistant, assistant-only,
 *    assistant-before-stop, and truncated-stream deliveries.
 * 2. Empty/whitespace-only `thinking` blocks (such as `thinking.display:
 *    "omitted"`) never survive completion in either live state or replay.
 * 3. `redacted_thinking` blocks project onto `summary: [CLAUDE_REDACTED_THINKING_SUMMARY]`
 *    with empty `content`, and their opaque encrypted `data` never leaks into
 *    any notification or persisted entry.
 * 4. Every settled Claude reasoning entry defers cleanly under
 *    `projectThreadDisplay(..., { deferReasoningBodies: true })` with a bounded
 *    preview (`<= 96` chars) and hydrates back to its exact `summary`/`content`
 *    when queried by `bodyRef`.
 */

type GeneratedBlock =
  | { kind: "thinking"; initial: string; deltas: string[]; hasSignature: boolean }
  | { kind: "empty_thinking"; initial: string; deltas: string[] }
  | { kind: "redacted_thinking"; data: string }
  | { kind: "other" };

type DeliveryMode =
  | "streamed-per-block"
  | "streamed-combined"
  | "assistant-only"
  | "assistant-before-stop"
  | "truncated-stream";

type GeneratedMessage = {
  blocks: GeneratedBlock[];
  delivery: DeliveryMode;
  explicitMessageStop: boolean;
};

const thoughtChunkArb = fc.constantFrom(
  "Inspecting token bucket state.\n",
  "Checking retry backoff cap. ",
  "**Planning fix**\nUpdate the Claude handler.",
  "Edge case: empty delta frame.",
  "Verify deferred hydration preview.",
);

const whitespaceChunkArb = fc.constantFrom("", " ", "\n", "  \t\n ");

const generatedBlockArb: fc.Arbitrary<GeneratedBlock> = fc.oneof(
  fc.record({
    kind: fc.constant("thinking" as const),
    initial: fc.constantFrom("", "Initial thought: "),
    deltas: fc.array(fc.oneof(thoughtChunkArb, fc.constant("")), { minLength: 1, maxLength: 4 }),
    hasSignature: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("empty_thinking" as const),
    initial: whitespaceChunkArb,
    deltas: fc.array(whitespaceChunkArb, { minLength: 0, maxLength: 3 }),
  }),
  fc.record({
    kind: fc.constant("redacted_thinking" as const),
    data: fc.constantFrom("opaque-secret-blob-1", "EoMBCkYICBgCKkAsecretCiphertext=="),
  }),
  fc.constant({ kind: "other" as const }),
);

const generatedMessageArb: fc.Arbitrary<GeneratedMessage> = fc.record({
  blocks: fc.array(generatedBlockArb, { minLength: 1, maxLength: 5 }),
  delivery: fc.constantFrom<DeliveryMode>(
    "streamed-per-block",
    "streamed-combined",
    "assistant-only",
    "assistant-before-stop",
    "truncated-stream",
  ),
  explicitMessageStop: fc.boolean(),
});

/**
 * Mirrors the shared renderer reasoning reduction (`useThreadSessionState`)
 * using the real `buildCodexReasoningEntry` and `applyCodexReasoningDelta`.
 */
function reduceLiveReasoningNotifications(
  notifications: readonly AppServerNotification[],
  turnId: string,
): AppServerThreadReasoningEntry[] {
  const orderedIds: string[] = [];
  const entries = new Map<string, AppServerThreadReasoningEntry>();
  let now = 10_000;

  for (const notification of notifications) {
    now += 5;
    if (notification.method === "item/started" || notification.method === "item/completed") {
      const item = notification.params.item as Record<string, unknown> | undefined;
      if (!item || item.type !== "reasoning" || typeof item.id !== "string") continue;
      const completed = notification.method === "item/completed";
      const existing = entries.get(item.id);
      const next = buildCodexReasoningEntry(item, {
        createdAt: now,
        ...(completed ? { completedAt: now } : {}),
        status: completed ? "completed" : "in_progress",
        turn: { id: turnId, status: completed ? "completed" : "in_progress" },
        existing,
      });
      if (!next) continue;
      if (completed && !hasReasoningEntryText(next)) {
        entries.delete(item.id);
        const index = orderedIds.indexOf(item.id);
        if (index !== -1) orderedIds.splice(index, 1);
        continue;
      }
      if (!entries.has(item.id)) orderedIds.push(item.id);
      entries.set(item.id, next);
      continue;
    }
    if (
      notification.method === "item/reasoning/textDelta"
      || notification.method === "item/reasoning/summaryTextDelta"
      || notification.method === "item/reasoning/summaryPartAdded"
    ) {
      const deltaNotification = notification as CodexReasoningDeltaNotification;
      const itemId = deltaNotification.params.itemId;
      const existing = entries.get(itemId);
      const next = applyCodexReasoningDelta(existing, deltaNotification, {
        now,
        turn: { id: turnId, status: "in_progress" },
      });
      if (!entries.has(itemId)) orderedIds.push(itemId);
      entries.set(itemId, next);
    }
  }

  return orderedIds.map((id) => entries.get(id)!);
}

function toAssistantContentBlock(block: GeneratedBlock): Record<string, unknown> {
  if (block.kind === "redacted_thinking") {
    return { type: "redacted_thinking", data: block.data };
  }
  if (block.kind === "thinking" || block.kind === "empty_thinking") {
    return {
      type: "thinking",
      thinking: `${block.initial}${block.deltas.join("")}`,
      signature: "sig-opaque",
    };
  }
  return { type: "text", text: "assistant text" };
}

function expectedReasoningProjection(messages: readonly GeneratedMessage[]) {
  return messages.flatMap((message, msgIndex) => {
    const messageId = `msg_${msgIndex}`;
    let ordinal = 0;
    return message.blocks.flatMap((block) => {
      if (block.kind === "other") return [];
      const id = claudeReasoningEntryId(messageId, ordinal++);
      if (block.kind === "redacted_thinking") {
        return [{ id, summary: [CLAUDE_REDACTED_THINKING_SUMMARY], content: [] as string[] }];
      }
      const fullText = `${block.initial}${block.deltas.join("")}`;
      if (!/\S/.test(fullText)) return [];
      return [{ id, summary: [] as string[], content: [fullText] }];
    });
  });
}

function runGeneratedTurn(messages: readonly GeneratedMessage[]) {
  const threadId = "11111111-2222-4333-8444-555555555555";
  const turnId = "turn-prop-1";
  const entries = new Map<string, AppServerThreadEntry>();
  let clock = 1_000;
  const tracker = new ClaudeTurnReasoningTracker(threadId, turnId, entries, () => {
    clock += 100;
    return clock;
  });

  const notifications: AppServerNotification[] = [];
  const persistedLines: ClaudeHistoryLine[] = [];
  const apply = (mutation: ClaudeReasoningMutation) => {
    for (const entry of mutation.persisted) persistedLines.push(entry);
    for (const notification of mutation.notifications) notifications.push(notification);
  };

  messages.forEach((message, msgIndex) => {
    const messageId = `msg_${msgIndex}`;
    if (message.delivery === "assistant-only") {
      for (const block of message.blocks) {
        if (block.kind !== "other") {
          apply(tracker.onAssistantBlock(messageId, toAssistantContentBlock(block)));
        }
      }
      return;
    }

    apply(tracker.onMessageStart(messageId));
    message.blocks.forEach((block, blockIndex) => {
      if (block.kind === "other") return;
      if (block.kind === "redacted_thinking") {
        apply(tracker.onContentBlockStart(messageId, blockIndex, { type: "redacted_thinking", data: block.data }));
      } else {
        apply(tracker.onContentBlockStart(messageId, blockIndex, { type: "thinking", thinking: block.initial }));
        for (const delta of block.deltas) {
          apply(tracker.onThinkingDelta(messageId, blockIndex, delta));
        }
      }

      if (message.delivery === "assistant-before-stop") {
        apply(tracker.onAssistantBlock(messageId, toAssistantContentBlock(block)));
        apply(tracker.onContentBlockStop(blockIndex));
      } else if (message.delivery !== "truncated-stream") {
        apply(tracker.onContentBlockStop(blockIndex));
        if (message.delivery === "streamed-per-block") {
          apply(tracker.onAssistantBlock(messageId, toAssistantContentBlock(block)));
        }
      }
    });

    if (message.explicitMessageStop && message.delivery !== "truncated-stream") {
      apply(tracker.onMessageStop());
    }
    if (message.delivery === "streamed-combined") {
      for (const block of message.blocks) {
        if (block.kind !== "other") {
          apply(tracker.onAssistantBlock(messageId, toAssistantContentBlock(block)));
        }
      }
    }
  });

  // Mirror `completeTurn`: settle any still-active blocks before turn end.
  apply(tracker.settleActive(clock + 100));
  persistedLines.push({
    type: "pwragent_turn_end",
    turnId,
    status: "completed",
    startedAt: 1_000,
    completedAt: clock + 100,
    createdAt: clock + 100,
  });

  const history = new ClaudeTranscriptHistory();
  history.apply(persistedLines);

  return {
    threadId,
    turnId,
    entries,
    notifications,
    history,
    persistedLines,
  };
}

describe("Claude Code reasoning projection properties", () => {
  it("maintains strict live/replay parity, drops empty thinking, and never leaks redacted ciphertext", () => {
    fc.assert(
      fc.property(fc.array(generatedMessageArb, { minLength: 1, maxLength: 6 }), (messages) => {
        const result = runGeneratedTurn(messages);
        const expected = expectedReasoningProjection(messages);

        const liveReduced = reduceLiveReasoningNotifications(result.notifications, result.turnId);
        const mapEntries = [...result.entries.values()].filter(
          (entry): entry is AppServerThreadReasoningEntry => entry.type === "reasoning",
        );
        const replayedEntries = result.history.entries().filter(
          (entry): entry is AppServerThreadReasoningEntry => entry.type === "reasoning",
        );

        const shape = (list: readonly AppServerThreadReasoningEntry[]) =>
          list.map((entry) => ({
            id: entry.id,
            summary: entry.summary,
            content: entry.content,
          }));

        expect(shape(liveReduced)).toEqual(expected);
        expect(shape(mapEntries)).toEqual(expected);
        expect(shape(replayedEntries)).toEqual(expected);

        for (const entry of [...liveReduced, ...mapEntries, ...replayedEntries]) {
          expect(entry.status).toBe("completed");
          expect(hasInlineReasoningBodyText(entry)).toBe(true);
        }

        // Opaque redacted_thinking ciphertext must never appear in notifications or history.
        const serializedNotifications = JSON.stringify(result.notifications);
        const serializedReplay = JSON.stringify(replayedEntries);
        expect(serializedNotifications).not.toContain("opaque-secret-blob-1");
        expect(serializedNotifications).not.toContain("secretCiphertext");
        expect(serializedReplay).not.toContain("opaque-secret-blob-1");
        expect(serializedReplay).not.toContain("secretCiphertext");
      }),
    );
  });

  it("defers every settled Claude reasoning entry on cold transcript reads and round-trips via bodyRef", () => {
    fc.assert(
      fc.property(fc.array(generatedMessageArb, { minLength: 1, maxLength: 5 }), (messages) => {
        const result = runGeneratedTurn(messages);
        const fullEntries = result.history.entries();
        const replay: AppServerThreadReplay = {
          entries: fullEntries,
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
          threadStatus: "idle",
        };
        const projected = projectThreadDisplay(
          {
            backend: "claude",
            threadId: result.threadId,
            fetchedAt: 50_000,
            replay,
            threadStatus: "idle",
          },
          {
            backend: "claude",
            threadId: result.threadId,
            display: { resource: "transcript", deferReasoningBodies: true },
          },
        );

        const fullReasonings = fullEntries.filter(
          (entry): entry is AppServerThreadReasoningEntry => entry.type === "reasoning",
        );
        const deferredReasonings = projected.replay.entries.filter(
          (entry): entry is AppServerThreadReasoningEntry => entry.type === "reasoning",
        );

        expect(deferredReasonings).toHaveLength(fullReasonings.length);
        for (let i = 0; i < fullReasonings.length; i += 1) {
          const original = fullReasonings[i]!;
          const deferred = deferredReasonings[i]!;
          expect(deferred.bodyDeferred).toBe(true);
          expect(deferred.summary).toEqual([]);
          expect(deferred.content).toEqual([]);
          expect(typeof deferred.preview).toBe("string");
          expect(deferred.preview!.length).toBeGreaterThan(0);
          expect(deferred.preview!.length).toBeLessThanOrEqual(96);
          expect(deferred.bodyRef).toMatchObject({
            backend: "claude",
            threadId: result.threadId,
            turnId: result.turnId,
            entryId: original.id,
          });
          // Targeted hydration lookup by `bodyRef` restores the exact original body.
          const hydrated = fullEntries.find(
            (entry): entry is AppServerThreadReasoningEntry =>
              entry.type === "reasoning"
              && entry.id === deferred.bodyRef!.entryId
              && entry.turn?.id === deferred.bodyRef!.turnId,
          );
          expect(hydrated).toBeDefined();
          expect(hydrated!.summary).toEqual(original.summary);
          expect(hydrated!.content).toEqual(original.content);
        }
      }),
    );
  });

  it("does not emit duplicate completions or writes when assistant confirms an identical streamed thinking block", () => {
    const entries = new Map<string, AppServerThreadEntry>();
    let now = 1_000;
    const tracker = new ClaudeTurnReasoningTracker("thread-1", "turn-1", entries, () => {
      now += 250;
      return now;
    });

    expect(tracker.onMessageStart("msg_1")).toEqual({ persisted: [], notifications: [] });
    const started = tracker.onContentBlockStart("msg_1", 0, { type: "thinking", thinking: "" });
    expect(started.persisted).toEqual([]);
    expect(started.notifications).toHaveLength(1);
    expect(started.notifications[0]?.method).toBe("item/started");

    const delta = tracker.onThinkingDelta("msg_1", 0, "Checking diff.");
    expect(delta.persisted).toEqual([]);
    expect(delta.notifications).toEqual([{
      method: "item/reasoning/textDelta",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "reasoning:msg_1:0",
        contentIndex: 0,
        delta: "Checking diff.",
      },
    }]);

    const stopped = tracker.onContentBlockStop(0);
    expect(stopped.persisted).toHaveLength(1);
    expect(stopped.notifications).toHaveLength(1);
    expect(stopped.notifications[0]?.method).toBe("item/completed");

    // Authoritative assistant message with identical text is a clean no-op.
    const confirmed = tracker.onAssistantBlock("msg_1", {
      type: "thinking",
      thinking: "Checking diff.",
      signature: "sig-1",
    });
    expect(confirmed).toEqual({ persisted: [], notifications: [] });
  });

  it("drops omitted empty thinking blocks cleanly on content_block_stop and preserves live/replay parity", () => {
    const entries = new Map<string, AppServerThreadEntry>();
    const tracker = new ClaudeTurnReasoningTracker("thread-1", "turn-1", entries, () => 2_000);
    const allNotifications: AppServerNotification[] = [];

    allNotifications.push(...tracker.onMessageStart("msg_omitted").notifications);
    allNotifications.push(...tracker.onContentBlockStart("msg_omitted", 0, { type: "thinking", thinking: "" }).notifications);
    allNotifications.push(...tracker.onThinkingDelta("msg_omitted", 0, "").notifications);
    const stop = tracker.onContentBlockStop(0);
    allNotifications.push(...stop.notifications);

    expect(stop.persisted).toEqual([]);
    expect(entries.size).toBe(0);
    expect(reduceLiveReasoningNotifications(allNotifications, "turn-1")).toEqual([]);
    expect(tracker.onAssistantBlock("msg_omitted", { type: "thinking", thinking: "", signature: "sig" })).toEqual({
      persisted: [],
      notifications: [],
    });
  });

  it("settles a truncated earlier stream before persisting an assistant-only follow-up message", () => {
    // Shrunk counterexample: msg_0 streamed without content_block_stop/message_stop,
    // followed by msg_1 delivered assistant-only without message_start.
    const result = runGeneratedTurn([
      {
        blocks: [{ kind: "thinking", initial: "", deltas: ["First thought"], hasSignature: false }],
        delivery: "truncated-stream",
        explicitMessageStop: false,
      },
      {
        blocks: [{ kind: "thinking", initial: "", deltas: ["Second thought"], hasSignature: false }],
        delivery: "assistant-only",
        explicitMessageStop: false,
      },
    ]);
    const liveIds = reduceLiveReasoningNotifications(result.notifications, result.turnId).map((e) => e.id);
    const replayIds = result.history.entries()
      .filter((entry): entry is AppServerThreadReasoningEntry => entry.type === "reasoning")
      .map((entry) => entry.id);
    expect(liveIds).toEqual(["reasoning:msg_0:0", "reasoning:msg_1:0"]);
    expect(replayIds).toEqual(["reasoning:msg_0:0", "reasoning:msg_1:0"]);
  });

  it("ignores late thinking_delta after content_block_stop, duplicate starts, and stray deltas on redacted blocks", () => {
    // Shrunk MBT counterexample #1: a late thinking_delta on an already-stopped
    // block index previously auto-started a ghost reasoning entry and shifted
    // subsequent ordinals out of alignment with assistantCursor reconciliation.
    const entries = new Map<string, AppServerThreadEntry>();
    let now = 1_000;
    const tracker = new ClaudeTurnReasoningTracker("thread-1", "turn-1", entries, () => {
      now += 50;
      return now;
    });
    const notifications: AppServerNotification[] = [];
    const apply = (mutation: ClaudeReasoningMutation) => {
      notifications.push(...mutation.notifications);
    };

    apply(tracker.onMessageStart("msg_0"));
    apply(tracker.onContentBlockStart("msg_0", 0, { type: "thinking", thinking: "" }));
    // Duplicate content_block_start on the same index must be ignored.
    expect(tracker.onContentBlockStart("msg_0", 0, { type: "thinking", thinking: "dup" })).toEqual({
      persisted: [],
      notifications: [],
    });
    apply(tracker.onThinkingDelta("msg_0", 0, "Step A. "));
    apply(tracker.onContentBlockStop(0));
    // Late thinking_delta after stop must not spawn a ghost reasoning block.
    expect(tracker.onThinkingDelta("msg_0", 0, "LATE_GHOST")).toEqual({
      persisted: [],
      notifications: [],
    });
    apply(tracker.onAssistantBlock("msg_0", { type: "thinking", thinking: "Step A. ", signature: "sig" }));

    // Stray thinking_delta on a redacted_thinking index must be ignored.
    apply(tracker.onContentBlockStart("msg_0", 1, { type: "redacted_thinking", data: "opaque" }));
    expect(tracker.onThinkingDelta("msg_0", 1, "STRAY_ON_REDACTED")).toEqual({
      persisted: [],
      notifications: [],
    });
    apply(tracker.onContentBlockStop(1));
    apply(tracker.onAssistantBlock("msg_0", { type: "redacted_thinking", data: "opaque" }));

    // Following thinking block must keep ordinal 2 and reconcile cleanly.
    apply(tracker.onContentBlockStart("msg_0", 2, { type: "thinking", thinking: "" }));
    apply(tracker.onThinkingDelta("msg_0", 2, "Step B."));
    apply(tracker.onContentBlockStop(2));
    apply(tracker.onAssistantBlock("msg_0", { type: "thinking", thinking: "Step B.", signature: "sig" }));

    const live = reduceLiveReasoningNotifications(notifications, "turn-1");
    const persisted = [...entries.values()].filter(
      (entry): entry is AppServerThreadReasoningEntry => entry.type === "reasoning",
    );
    expect(live.map((entry) => [entry.id, entry.summary, entry.content])).toEqual([
      ["reasoning:msg_0:0", [], ["Step A. "]],
      ["reasoning:msg_0:1", [CLAUDE_REDACTED_THINKING_SUMMARY], []],
      ["reasoning:msg_0:2", [], ["Step B."]],
    ]);
    expect(persisted.map((entry) => [entry.id, entry.summary, entry.content])).toEqual(
      live.map((entry) => [entry.id, entry.summary, entry.content]),
    );
    expect(JSON.stringify(notifications)).not.toContain("LATE_GHOST");
    expect(JSON.stringify(notifications)).not.toContain("STRAY_ON_REDACTED");
  });

  it("streams thinking_delta chunks with O(1) persistence and strictly linear notification bytes", () => {
    const measurements: Array<{ chunks: number; persistedCount: number; completedCount: number; deltaBytes: number }> = [];
    for (const chunks of [200, 400, 800]) {
      const entries = new Map<string, AppServerThreadEntry>();
      const tracker = new ClaudeTurnReasoningTracker("thread-scale", "turn-scale", entries, () => 1_000);
      let persistedCount = 0;
      let completedCount = 0;
      let deltaBytes = 0;

      tracker.onMessageStart("msg_stream");
      tracker.onContentBlockStart("msg_stream", 0, { type: "thinking", thinking: "" });
      for (let i = 0; i < chunks; i += 1) {
        const delta = tracker.onThinkingDelta("msg_stream", 0, "abcd");
        persistedCount += delta.persisted.length;
        for (const notification of delta.notifications) {
          deltaBytes += Buffer.byteLength(JSON.stringify(notification), "utf8");
        }
      }
      const stop = tracker.onContentBlockStop(0);
      persistedCount += stop.persisted.length;
      completedCount += stop.notifications.length;
      const confirm = tracker.onAssistantBlock("msg_stream", {
        type: "thinking",
        thinking: "abcd".repeat(chunks),
        signature: "sig",
      });
      persistedCount += confirm.persisted.length;
      completedCount += confirm.notifications.length;
      measurements.push({ chunks, persistedCount, completedCount, deltaBytes });
    }

    for (const m of measurements) {
      expect(m.persistedCount).toBe(1);
      expect(m.completedCount).toBe(1);
    }
    expect(measurements[1]!.deltaBytes / measurements[0]!.deltaBytes).toBeCloseTo(2, 2);
    expect(measurements[2]!.deltaBytes / measurements[1]!.deltaBytes).toBeCloseTo(2, 2);
  });

  it("preserves streamed thinking text when an empty assistant thinking block arrives before content_block_stop", () => {
    const entries = new Map<string, AppServerThreadEntry>();
    let now = 1_000;
    const tracker = new ClaudeTurnReasoningTracker("thread-1", "turn-1", entries, () => {
      now += 50;
      return now;
    });
    const notifications: AppServerNotification[] = [];
    const persisted: AppServerThreadReasoningEntry[] = [];
    const apply = (mutation: ClaudeReasoningMutation) => {
      notifications.push(...mutation.notifications);
      persisted.push(...mutation.persisted);
    };

    apply(tracker.onMessageStart("msg_early"));
    apply(tracker.onContentBlockStart("msg_early", 0, { type: "thinking", thinking: "" }));
    apply(tracker.onThinkingDelta("msg_early", 0, "Streamed thought before early assistant frame."));
    // Early assistant frame with empty/whitespace thinking arrives before content_block_stop.
    apply(tracker.onAssistantBlock("msg_early", { type: "thinking", thinking: "   ", signature: "sig" }));
    apply(tracker.onContentBlockStop(0));

    // Also verify truly empty stream + early empty assistant block still drops cleanly in both live and replay.
    apply(tracker.onContentBlockStart("msg_early", 1, { type: "thinking", thinking: "" }));
    apply(tracker.onAssistantBlock("msg_early", { type: "thinking", thinking: "", signature: "sig2" }));
    apply(tracker.onContentBlockStop(1));

    const live = reduceLiveReasoningNotifications(notifications, "turn-1");
    expect(live.map((entry) => [entry.id, entry.content])).toEqual([
      ["reasoning:msg_early:0", ["Streamed thought before early assistant frame."]],
    ]);
    expect(persisted.map((entry) => [entry.id, entry.content])).toEqual([
      ["reasoning:msg_early:0", ["Streamed thought before early assistant frame."]],
    ]);
    expect([...entries.values()].map((entry) => entry.id)).toEqual(["reasoning:msg_early:0"]);
  });
});
